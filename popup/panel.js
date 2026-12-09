/*
Live Sessions toolbar panel: this window (name, saved status, stash, duplicate, tidy), then every window to switch to,
move the current tab to, or reopen. The sidebar and full page have everything else.
*/

import { parseFolderTitle, snoozePresets, formatWhen, toLocalInput } from '../sessions.js';

/** @import { WindowId, BNodeId, BNode, Window } from '../types.js' */

/**
 * @typedef Entry
 * @property {'open' | 'saved' | 'remote'} kind
 * @property {string} [looseId] - An unnamed closed window kept on this device (not in bookmarks)
 * @property {string} name
 * @property {string} [title] - Shown when there's no name
 * @property {number} count
 * @property {WindowId} [windowId]
 * @property {BNodeId[]} [folderIds]
 * @property {boolean} [isPrivate]
 * @property {boolean} [isSaved]
 * @property {boolean} [stashed]
 * @property {import('../sessions.js').FolderMeta} [meta] - Note, snooze, kept unnamed
 * @property {number?} [daysLeft] - A closed window: days before it goes to the Recycle bin
 * @property {string} [device]
 * @property {string[]} haystack - Lowercased texts to search (name, tab titles and addresses)
 */

const MAX_SAVED = 8;
const $ = id => document.getElementById(id);
const $name = /** @type {HTMLInputElement} */ ($('name'));
const $search = /** @type {HTMLInputElement} */ ($('search'));
const $list = $('list');

const state = {
    /** @type {Window?} */ current: null,
    currentName: '',
    currentSaved: false,
    /** @type {Entry[]} */ entries: [],
    needsSetup: 0,
    /** @type {Set<string>} Lists showing every entry */ showAll: new Set(),
    /** @type {string[]} */ sectionOrder: ['open', 'imported', 'stashed', 'closed'],
    expireDays: 14,
    focusIndex: -1,
    allowPrivate: false,
};

/**
 * @param {string} tag
 * @param {Object} [props]
 * @param {...(Node | string | null)} children
 * @returns {HTMLElement}
 */
function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') el.className = value;
        else if (key === 'text') el.textContent = value;
        else el.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children)
        if (child) el.append(child);
    return el;
}

const send = message => browser.runtime.sendMessage(message);

/**
 * @param {{ title: string, url?: string, children?: any[] }[]} children
 * @returns {{ title: string, url: string }[]}
 */
const flatLinks = children => children.flatMap(child => child.url ? [{ title: child.title, url: child.url }] : flatLinks(child.children ?? []));

// ─── Loading ────────────────────────────────────────────────────────────────

async function load() {
    const [windows, current, info, closed, { section_order }] = await Promise.all([
        browser.windows.getAll({ populate: true, windowTypes: ['normal'] }),
        browser.windows.getCurrent(),
        send({ type: 'mirrorInfo' }).catch(() => null),
        send({ type: 'historyClosedTimes' }).catch(() => null),
        browser.storage.local.get('section_order').catch(() => ({})),
    ]);
    const closedTimes = closed?.times ?? {};
    state.expireDays = closed?.days ?? 14;
    const stashDays = closed?.stashDays ?? 0;
    if (Array.isArray(section_order))
        state.sectionOrder = [...section_order, ...['open', 'imported', 'stashed', 'closed', 'bin'].filter(c => !section_order.includes(c))];
    const values = await Promise.all(windows.map(async w => ({
        name: (await browser.sessions.getWindowValue(w.id, 'givenName')) || '',
        lsid: (await browser.sessions.getWindowValue(w.id, 'lsId')) || null,
        lastFocused: (await browser.sessions.getWindowValue(w.id, 'lastFocused')) || 0,
    })));

    const openLsids = new Set();
    const openNames = new Set();
    /** @type {Entry[]} */ const open = [];
    windows.forEach((window, i) => {
        const { name, lsid } = values[i];
        if (lsid) openLsids.add(lsid);
        if (name) openNames.add(name.toLowerCase());
        if (window.id === current.id) {
            state.current = window;
            state.currentName = name;
            state.currentSaved = !!name && !window.incognito;
            return;
        }
        open.push({
            kind: 'open', name, count: window.tabs.length, windowId: window.id, isPrivate: window.incognito,
            isSaved: !!name && !window.incognito,
            title: window.tabs.find(tab => tab.active)?.title ?? '',
            haystack: [name, ...window.tabs.flatMap(tab => [tab.title, tab.url])].map(text => (text ?? '').toLowerCase()),
            lastFocused: values[i].lastFocused,
        });
    });
    open.sort((a, b) => b.lastFocused - a.lastFocused);

    // Saved windows: this computer's closed and stashed ones, then other computers' that aren't here
    /** @type {Entry[]} */ const saved = [];
    /** @type {Map<string, Entry>} */ const remote = new Map();
    state.needsSetup = 0;
    const root = info && (await browser.bookmarks.getSubTree(info.rootId).catch(() => [null]))[0];
    for (const device of root?.children ?? []) {
        if (device.url) continue;
        const isOwn = device.id === info.deviceFolderId;
        if (!isOwn && device.children?.some(node => node.url)) { state.needsSetup++; continue; }
        for (const folder of device.children ?? []) {
            if (folder.url) continue;
            const [name, lsid, stashed, meta] = parseFolderTitle(folder.title);
            if (!lsid) { state.needsSetup++; continue; }
            const bookmarks = (folder.children ?? []).filter(node => node.url);
            const haystack = [name, meta.note, ...bookmarks.flatMap(b => [b.title, b.url])].map(text => (text ?? '').toLowerCase());
            if (isOwn) {
                const closedAt = closedTimes[lsid];
                const limit = stashed ? (meta.until > Date.now() ? 0 : stashDays) : state.expireDays;
                const daysLeft = limit > 0 ? limit - (closedAt ? (Date.now() - closedAt) / 86400000 : 0) : null;
                if (!openLsids.has(lsid))
                    saved.push({ kind: 'saved', name, count: bookmarks.length, folderIds: [folder.id], stashed, meta, daysLeft, haystack, time: folder.dateGroupModified ?? 0 });
            } else if (!openNames.has(name.toLowerCase())) {
                const key = name.toLowerCase();
                const entry = remote.get(key);
                if (entry) {
                    entry.folderIds.push(folder.id);
                    entry.device += `, ${device.title}`;
                    entry.haystack.push(...haystack);
                } else {
                    remote.set(key, { kind: 'remote', name, count: bookmarks.length, folderIds: [folder.id], device: device.title, haystack });
                }
            }
        }
    }
    for (const entry of closed?.loose ?? []) {
        const links = flatLinks(entry.children);
        const daysLeft = state.expireDays > 0 ? state.expireDays - (Date.now() - entry.time) / 86400000 : null;
        saved.push({ kind: 'saved', looseId: entry.id, name: entry.name, count: links.length, stashed: false, meta: { unnamed: true }, daysLeft,
            haystack: [entry.name, ...links.flatMap(l => [l.title, l.url])].map(text => (text ?? '').toLowerCase()), time: entry.time });
    }
    const savedNames = new Set(saved.filter(e => !e.looseId).map(entry => entry.name.toLowerCase()));
    // Stashed: ones that are back first, then snoozed ones by when they come back, then the rest. Closed: latest first
    const rank = e => e.meta?.woke ? 0 : e.meta?.until ? 1 : 2;
    saved.sort((a, b) => (rank(a) - rank(b)) || ((a.meta?.until ?? 0) - (b.meta?.until ?? 0)) || (b.time - a.time));
    state.entries = [...open, ...saved, ...[...remote.values()].filter(entry => !savedNames.has(entry.name.toLowerCase()))];
}

// ─── Rendering ──────────────────────────────────────────────────────────────

function renderCurrent() {
    const window = state.current;
    if (document.activeElement !== $name)
        $name.value = state.currentName;
    const $dot = $('currentDot');
    $dot.className = `dot${window.incognito ? ' private' : state.currentSaved ? ' saved' : ''}`;
    const tabs = `${window.tabs.length} tab${window.tabs.length === 1 ? '' : 's'}`;
    $('currentStatus').replaceChildren(...(window.incognito
        ? [h('span', { class: 'private', text: 'Private' }), ` · not saved · ${tabs}`]
        : state.currentSaved
            ? [h('span', { class: 'saved', text: '✓ Saved' }), ` · ${tabs} · keeps saving as you go`]
            : [`Not named · ${tabs}`, h('span', { class: 'soft', text: state.expireDays > 0 ? ` · kept ${state.expireDays} days after closing` : ' · kept after closing' })]));
    $('stash').disabled = $('stashLater').disabled = window.incognito;
}

function renderList() {
    const query = $search.value.trim().toLowerCase();
    const matches = entry => !query || entry.haystack.some(text => text.includes(query));
    const visible = state.entries.filter(matches);
    const lists = {
        open: ['Open windows', visible.filter(e => e.kind === 'open')],
        stashed: ['Stashed windows', visible.filter(e => e.kind === 'saved' && e.stashed)],
        closed: ['Closed windows', visible.filter(e => e.kind === 'saved' && !e.stashed)],
    };

    const children = [];
    for (const category of state.sectionOrder) {
        if (category === 'imported') {
            if (!query && state.needsSetup) {
                const $setup = h('div', { class: 'more attention', text: `${state.needsSetup} imported folder${state.needsSetup === 1 ? '' : 's'} need${state.needsSetup === 1 ? 's' : ''} setup →` });
                $setup.addEventListener('click', openSidebar);
                children.push($setup);
            }
            continue;
        }
        const [heading, entries] = lists[category] ?? [null, []];
        if (!entries.length)
            continue;
        const shown = query || category === 'open' || state.showAll.has(category) ? entries : entries.slice(0, MAX_SAVED);
        children.push(h('div', { class: 'heading', text: heading, title: category === 'closed' ? (state.expireDays > 0 ? `Kept for ${state.expireDays} days after you last use them` : null) : null }));
        children.push(...shown.map(entry => itemRow(entry, query)));
        if (shown.length < entries.length) {
            const $more = h('div', { class: 'more', text: `Show ${entries.length - shown.length} more` });
            $more.addEventListener('click', () => { state.showAll.add(category); renderList(); });
            children.push($more);
        }
    }
    const remote = visible.filter(e => e.kind === 'remote');
    if (remote.length) {
        children.push(h('div', { class: 'heading', text: 'On other computers' }));
        children.push(...remote.map(entry => itemRow(entry, query)));
    }
    if (!visible.length)
        children.push(h('div', { class: 'empty', text: query ? 'Nothing matches.' : 'No other windows yet. Name this one to keep it saved.' }));
    $list.replaceChildren(...children);
    setFocus(query && visible.length ? 0 : -1);
}

/**
 * @param {Entry} entry
 * @param {string} query
 * @returns {HTMLElement}
 */
function itemRow(entry, query) {
    const dot = entry.kind === 'open'
        ? (entry.isPrivate ? 'private' : entry.isSaved ? 'saved' : '')
        : entry.kind === 'remote' ? 'remote' : entry.stashed ? 'stashed' : 'closed';
    const label = entry.name || entry.title || '(unnamed window)';
    const tags = [];
    if (entry.isPrivate) tags.push('private');
    if (entry.meta?.until) tags.push(`⏰ ${formatWhen(entry.meta.until)}`);
    if (entry.daysLeft != null && entry.daysLeft <= 3) tags.push(entry.daysLeft < 1 ? 'goes today' : `goes in ${Math.ceil(entry.daysLeft)}d`);
    if (entry.device) tags.push(`on ${entry.device}`);
    if (query && entry.name && !entry.name.toLowerCase().includes(query)) {
        const tabMatches = entry.haystack.slice(1).filter(text => text.includes(query)).length;
        if (tabMatches) tags.push('tab matches');
    }

    const $row = h('div', { class: 'item', role: 'option', title: entry.kind === 'open' ? 'Switch to this window' : 'Open this window' },
        h('span', { class: `dot ${dot}` }),
        h('span', { class: `label${entry.name && !entry.meta?.unnamed ? '' : ' unnamed'}`, text: label, title: entry.meta?.unnamed ? 'Kept because it was closed without a name' : null }),
        entry.meta?.woke ? h('span', { class: 'back', text: 'back', title: 'Its snooze is over' }) : null,
        entry.meta?.note ? h('span', { class: 'note', text: entry.meta.note, title: entry.meta.note }) : null,
        tags.length ? h('span', { class: 'tag', text: tags.join(' · ') }) : null,
        h('span', { class: 'count', text: String(entry.count) }));

    // Quick action: move the current tab(s) there, or save them into a closed saved window
    let quick = null;
    if (entry.kind === 'open')
        quick = { label: 'Move tab here', title: 'Move the selected tab(s) to this window (Shift: and go there)', run: event => moveTabs(entry, event.shiftKey) };
    else if (entry.kind === 'saved' && !entry.looseId && !state.current.incognito)
        quick = { label: 'Save tab here', title: 'Save the selected tab(s) into this window and close them here', run: () => saveTabs(entry) };
    if (quick) {
        const $quick = h('button', { type: 'button', class: 'quick', title: quick.title, text: quick.label });
        $quick.addEventListener('click', event => { event.stopPropagation(); quick.run(event); });
        $row.append($quick);
    }
    $row.addEventListener('click', event => activate(entry, event.shiftKey));
    $row._entry = entry;
    $row._quick = quick;
    return $row;
}

// ─── Actions ────────────────────────────────────────────────────────────────

/**
 * @param {Entry} entry
 * @param {boolean} withTab - Shift: take the selected tab(s) along
 */
async function activate(entry, withTab) {
    if (entry.kind === 'open') {
        if (withTab)
            return moveTabs(entry, true);
        await browser.windows.update(entry.windowId, { focused: true });
    } else if (entry.looseId) {
        await send({ type: 'looseOpen', id: entry.looseId });
    } else {
        await send({ type: 'mirrorReopen', folderIds: entry.folderIds });
    }
    window.close();
}

/**
 * @param {Entry} entry
 * @param {boolean} go
 */
async function moveTabs(entry, go) {
    await send({ type: 'action', action: go ? 'bring' : 'send', windowId: entry.windowId });
    window.close();
}

/** @param {Entry} entry */
async function saveTabs(entry) {
    const tabs = await browser.tabs.query({ windowId: state.current.id, highlighted: true });
    try {
        const saved = await send({ type: 'panelSaveToFolder', folderId: entry.folderIds[0], tabIds: tabs.map(tab => tab.id) });
        toast(`Saved ${saved} tab${saved === 1 ? '' : 's'} into "${entry.name}"`);
        await refresh();
    } catch (e) {
        toast(e.message);
    }
}

async function saveName() {
    const name = $name.value.trim();
    if (name === state.currentName)
        return;
    await send({ type: 'panelSetName', windowId: state.current.id, name });
    await refresh();
    toast(name ? (state.current.incognito ? `Named "${state.currentName}"` : `Saved as "${state.currentName}"`) : 'Name removed; this window is no longer saved');
}

/**
 * @param {{ until?: number, note?: string }} [info]
 */
async function stash({ until, note } = {}) {
    if (!$name.value.trim()) {
        $name.classList.remove('attention');
        void $name.offsetWidth;
        $name.classList.add('attention');
        $name.focus();
        return toast('Name the window first, then stash it');
    }
    await saveName();
    await send({ type: 'mirrorStash', windowId: state.current.id, until, note: note || undefined }).catch(e => toast(e.message));
    window.close();
}

function toggleSnooze() {
    const $box = $('snoozeBox');
    $box.hidden = !$box.hidden;
    $('stashLater').setAttribute('aria-expanded', String(!$box.hidden));
    if ($box.hidden)
        return;
    const $chips = $('snoozeChips');
    $chips.replaceChildren();
    const noteValue = () => /** @type {HTMLInputElement} */ ($('note')).value.trim();
    const $plain = h('button', { type: 'button', class: 'chip', text: 'No snooze', title: 'Stash with just the note' });
    $plain.addEventListener('click', () => stash({ note: noteValue() }));
    $chips.append($plain);
    for (const preset of snoozePresets()) {
        const $chip = h('button', { type: 'button', class: 'chip', text: preset.label, title: `Comes back ${formatWhen(preset.time)}` });
        $chip.addEventListener('click', () => stash({ until: preset.time, note: noteValue() }));
        $chips.append($chip);
    }
    const $date = /** @type {HTMLInputElement} */ ($('snoozeDate'));
    $date.min = toLocalInput(Date.now());
    $date.value ||= toLocalInput(Date.now() + 86400000);
    $('note').focus();
}

function stashAtPicked() {
    const $date = /** @type {HTMLInputElement} */ ($('snoozeDate'));
    const until = $date.value ? new Date($date.value).getTime() : NaN;
    if (!(until > Date.now()))
        return toast('Pick a time in the future');
    stash({ until, note: /** @type {HTMLInputElement} */ ($('note')).value.trim() });
}

async function openSidebar() {
    await browser.sidebarAction.open().catch(() => {});
    window.close();
}

let toastTimer = 0;
/** @param {string} text */
function toast(text) {
    const $toast = $('toast');
    $toast.textContent = text;
    $toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => $toast.hidden = true, 2500);
}

async function refresh() {
    await load();
    renderCurrent();
    renderList();
}

// ─── Keyboard ───────────────────────────────────────────────────────────────

const rows = () => /** @type {HTMLElement[]} */ ([...$list.querySelectorAll('.item')]);

/** @param {number} index */
function setFocus(index) {
    const $rows = rows();
    state.focusIndex = Math.max(-1, Math.min(index, $rows.length - 1));
    $rows.forEach(($row, i) => $row.classList.toggle('focused', i === state.focusIndex));
    $rows[state.focusIndex]?.scrollIntoView({ block: 'nearest' });
}

$search.addEventListener('input', () => { state.showAll.clear(); renderList(); });
$search.addEventListener('keydown', event => {
    const $rows = rows();
    if (event.key === 'ArrowDown') { setFocus(state.focusIndex + 1); event.preventDefault(); }
    else if (event.key === 'ArrowUp') { setFocus(state.focusIndex - 1); event.preventDefault(); }
    else if (event.key === 'Enter') {
        const $row = $rows[Math.max(0, state.focusIndex)];
        if (!$row) return;
        if (event.ctrlKey && $row._quick) $row._quick.run(event);
        else activate($row._entry, event.shiftKey);
    }
});
$name.addEventListener('keydown', event => {
    if (event.key === 'Enter') { saveName(); $search.focus(); }
    else if (event.key === 'Escape' && $name.value !== state.currentName) { $name.value = state.currentName; event.preventDefault(); }
});
$name.addEventListener('change', saveName);

$('stash').addEventListener('click', () => stash());
$('stashLater').addEventListener('click', toggleSnooze);
$('snoozePick').addEventListener('click', stashAtPicked);
$('note').addEventListener('keydown', event => { if (event.key === 'Enter') stash({ note: /** @type {HTMLInputElement} */ ($('note')).value.trim() }); });
$('duplicate').addEventListener('click', async () => { await send({ type: 'mirrorOpenCopy', windowId: state.current.id }); window.close(); });
$('tidy').addEventListener('click', async () => {
    const removed = await send({ type: 'mirrorRemoveDuplicates', windowId: state.current.id });
    toast(removed ? `Closed ${removed} duplicate tab${removed === 1 ? '' : 's'}` : 'No duplicate tabs');
    await refresh();
});
$('openSidebar').addEventListener('click', openSidebar);
$('openPage').addEventListener('click', async () => { await send({ type: 'openManager' }); window.close(); });
$('settings').addEventListener('click', async () => { await browser.runtime.openOptionsPage(); window.close(); });
$('help').addEventListener('click', async () => { await send({ type: 'help' }); window.close(); });
$('newWindow').addEventListener('click', async () => { await send({ type: 'managerNewWindow' }); window.close(); });
$('newPrivate').addEventListener('click', async () => { await send({ type: 'managerNewWindow', incognito: true }); window.close(); });

// ─── Start ──────────────────────────────────────────────────────────────────

state.allowPrivate = await browser.extension.isAllowedIncognitoAccess().catch(() => false);
$('newPrivate').hidden = !state.allowPrivate;
await refresh();
$search.focus();
