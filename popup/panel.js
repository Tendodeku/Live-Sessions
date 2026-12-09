/*
Live Sessions toolbar panel: this window (name, saved status, stash, duplicate, tidy), then every window to switch to,
move the current tab to, or reopen. The sidebar and full page have everything else.
*/

import { parseTitleJSON } from '../background/stash.prop.js';

/** @import { WindowId, BNodeId, BNode, Window } from '../types.js' */

/**
 * @typedef Entry
 * @property {'open' | 'saved' | 'remote'} kind
 * @property {string} name
 * @property {string} [title] - Shown when there's no name
 * @property {number} count
 * @property {WindowId} [windowId]
 * @property {BNodeId[]} [folderIds]
 * @property {boolean} [isPrivate]
 * @property {boolean} [isSaved]
 * @property {boolean} [stashed]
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
    showAllSaved: false,
    focusIndex: -1,
    allowPrivate: false,
};

/**
 * @param {string} title
 * @returns {[name: string, lsid: string?, stashed: boolean]}
 */
function parseFolderTitle(title) {
    const [name, parsed] = parseTitleJSON(title);
    return [name, typeof parsed?.lsid === 'string' ? parsed.lsid : null, parsed?.stashed === true];
}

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

// ─── Loading ────────────────────────────────────────────────────────────────

async function load() {
    const [windows, current, info] = await Promise.all([
        browser.windows.getAll({ populate: true, windowTypes: ['normal'] }),
        browser.windows.getCurrent(),
        send({ type: 'mirrorInfo' }).catch(() => null),
    ]);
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
            const [name, lsid, stashed] = parseFolderTitle(folder.title);
            if (!lsid) { state.needsSetup++; continue; }
            const bookmarks = (folder.children ?? []).filter(node => node.url);
            const haystack = [name, ...bookmarks.flatMap(b => [b.title, b.url])].map(text => (text ?? '').toLowerCase());
            if (isOwn) {
                if (!openLsids.has(lsid))
                    saved.push({ kind: 'saved', name, count: bookmarks.length, folderIds: [folder.id], stashed, haystack, time: folder.dateGroupModified ?? 0 });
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
    const savedNames = new Set(saved.map(entry => entry.name.toLowerCase()));
    saved.sort((a, b) => b.time - a.time);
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
            : [`Not saved · ${tabs}`]));
    $('stash').disabled = window.incognito;
}

function renderList() {
    const query = $search.value.trim().toLowerCase();
    const matches = entry => !query || entry.haystack.some(text => text.includes(query));
    const visible = state.entries.filter(matches);
    const open = visible.filter(e => e.kind === 'open');
    const saved = visible.filter(e => e.kind === 'saved');
    const remote = visible.filter(e => e.kind === 'remote');
    const savedShown = query || state.showAllSaved ? saved : saved.slice(0, MAX_SAVED);

    const children = [];
    if (open.length) {
        children.push(h('div', { class: 'heading', text: 'Open windows' }));
        children.push(...open.map(entry => itemRow(entry, query)));
    }
    if (savedShown.length) {
        children.push(h('div', { class: 'heading', text: 'Saved windows' }));
        children.push(...savedShown.map(entry => itemRow(entry, query)));
        if (savedShown.length < saved.length) {
            const $more = h('div', { class: 'more', text: `Show ${saved.length - savedShown.length} more` });
            $more.addEventListener('click', () => { state.showAllSaved = true; renderList(); });
            children.push($more);
        }
    }
    if (remote.length) {
        children.push(h('div', { class: 'heading', text: 'On other computers' }));
        children.push(...remote.map(entry => itemRow(entry, query)));
    }
    if (!query && state.needsSetup) {
        const $setup = h('div', { class: 'more attention', text: `${state.needsSetup} imported folder${state.needsSetup === 1 ? '' : 's'} need${state.needsSetup === 1 ? 's' : ''} setup →` });
        $setup.addEventListener('click', openSidebar);
        children.push($setup);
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
    if (entry.stashed) tags.push('stashed');
    if (entry.device) tags.push(`on ${entry.device}`);
    if (query && entry.name && !entry.name.toLowerCase().includes(query)) {
        const tabMatches = entry.haystack.slice(1).filter(text => text.includes(query)).length;
        if (tabMatches) tags.push('tab matches');
    }

    const $row = h('div', { class: 'item', role: 'option', title: entry.kind === 'open' ? 'Switch to this window' : 'Open this window' },
        h('span', { class: `dot ${dot}` }),
        h('span', { class: `label${entry.name ? '' : ' unnamed'}`, text: label }),
        tags.length ? h('span', { class: 'tag', text: tags.join(' · ') }) : null,
        h('span', { class: 'count', text: String(entry.count) }));

    // Quick action: move the current tab(s) there, or save them into a closed saved window
    let quick = null;
    if (entry.kind === 'open')
        quick = { label: 'Move tab here', title: 'Move the selected tab(s) to this window (Shift: and go there)', run: event => moveTabs(entry, event.shiftKey) };
    else if (entry.kind === 'saved' && !state.current.incognito)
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

async function stash() {
    if (!$name.value.trim()) {
        $name.classList.remove('attention');
        void $name.offsetWidth;
        $name.classList.add('attention');
        $name.focus();
        return toast('Name the window first, then stash it');
    }
    await saveName();
    await send({ type: 'mirrorStash', windowId: state.current.id }).catch(e => toast(e.message));
    window.close();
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

$search.addEventListener('input', () => { state.showAllSaved = false; renderList(); });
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

$('stash').addEventListener('click', stash);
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
