/*
Live Sessions manager - one page used both as the sidebar panel and as a full page (#page).

Shows every window as a "group":
- Open windows (live tabs). If other devices have a window with the same name, their saved tabs are listed under it.
- Closed windows: this device's saved folders whose window isn't open, plus windows that only exist on other devices.

Tabs saved on other devices are read-only here (each device only writes its own folder; see SPEC.md D4).
*/

import { parseTitleJSON } from '../background/stash.prop.js';
import { deplaceholderize } from '../background/action.auto.js';
import * as Name from '../name.js';

/** @import { WindowId, BNodeId, BNode, Tab, Window } from '../types.js' */

/**
 * @typedef Item - One row: an open tab or a saved bookmark
 * @property {string} key - 't:<tabId>' or 'b:<bookmarkId>'
 * @property {'tab' | 'bm'} kind
 * @property {number | string} id
 * @property {number} index
 * @property {string} title
 * @property {string} url
 * @property {string} [favIconUrl]
 * @property {boolean} [pinned]
 * @property {boolean} [active]
 * @property {boolean} [discarded]
 * @property {Section} section
 */
/**
 * @typedef Section - A list of rows with one place they live in
 * @property {string?} label - e.g. "On Laptop"; null for the group's main list
 * @property {{ type: 'window', windowId: WindowId } | { type: 'folder', folderId: BNodeId } | null} target - null = read-only
 * @property {Item[]} items
 * @property {Group} group
 */
/**
 * @typedef Group - One window, open or closed
 * @property {string} key
 * @property {string} name
 * @property {Window?} open
 * @property {BNode?} ownFolder - This device's saved folder
 * @property {string?} lsid
 * @property {{ device: string, folder: BNode }[]} others - Same-name folders saved by other devices
 * @property {Section[]} sections
 */

const IS_PAGE = location.hash === '#page';
document.body.classList.add(IS_PAGE ? 'page' : 'sidebar');
const wideQuery = matchMedia('(min-width: 760px)');
const isWide = () => IS_PAGE && wideQuery.matches;

const $ = id => document.getElementById(id);
const $search = /** @type {HTMLInputElement} */ ($('search'));
const $nav = $('nav');
const $pane = $('pane');

const EXPANDED_KEY = 'liveSessions.expanded';

const state = {
    /** @type {Group[]} */ groups: [],
    /** @type {WindowId?} */ currentWindowId: null,
    query: '',
    /** @type {Set<string>} */ selected: new Set(),
    /** @type {string?} */ lastClickedKey: null,
    /** @type {Set<string>} */ expanded: new Set(readExpanded()),
    /** @type {string?} */ activeGroupKey: null,
    dragging: false,
    editing: false,
    refreshPending: false,
};
/** @type {Map<string, Item>} */ let itemsByKey = new Map();
/** @type {Map<string, Group>} */ let groupsByKey = new Map();


// ─── Loading ────────────────────────────────────────────────────────────────

async function load() {
    const [windows, currentWindow, info] = await Promise.all([
        browser.windows.getAll({ populate: true, windowTypes: ['normal'] }),
        browser.windows.getCurrent(),
        browser.runtime.sendMessage({ type: 'mirrorInfo' }).catch(() => null),
    ]);
    state.currentWindowId = currentWindow.id;

    const windowValues = await Promise.all(windows.map(async window => ({
        name: (await browser.sessions.getWindowValue(window.id, 'givenName')) || '',
        lsid: (await browser.sessions.getWindowValue(window.id, 'lsId')) || null,
    })));

    /** @type {BNode?} */
    const root = info && (await browser.bookmarks.getSubTree(info.rootId).catch(() => [null]))[0];

    /** @type {Group[]} */ const openGroups = [];
    /** @type {Group[]} */ const closedGroups = [];
    /** @type {Map<string, Group>} */ const openByLsid = new Map();

    windows.sort((a, b) => a.id - b.id);
    windows.forEach((window, i) => {
        const { name, lsid } = windowValues[i];
        const group = makeGroup(`w:${window.id}`, name, { open: window, lsid });
        const section = makeSection(group, null, { type: 'window', windowId: window.id });
        section.items = window.tabs.map(tab => tabItem(tab, section));
        openGroups.push(group);
        if (lsid)
            openByLsid.set(lsid, group);
    });

    // Saved folders: Live Sessions / <device> / <window>
    /** @type {{ device: string, folder: BNode }[]} */ const otherDeviceFolders = [];
    for (const device of root?.children ?? []) {
        if (device.type !== 'folder')
            continue;
        const isOwn = device.id === info.deviceFolderId;
        for (const folder of device.children ?? []) {
            if (folder.type !== 'folder')
                continue;
            const [name, lsid] = parseFolderTitle(folder.title);
            if (!isOwn) {
                otherDeviceFolders.push({ device: device.title, folder });
                continue;
            }
            const openGroup = lsid && openByLsid.get(lsid);
            if (openGroup) {
                openGroup.ownFolder = folder; // Window is open; its live tabs are shown instead
                continue;
            }
            const group = makeGroup(`f:${folder.id}`, name, { ownFolder: folder, lsid });
            const section = makeSection(group, null, { type: 'folder', folderId: folder.id });
            section.items = bookmarkItems(folder, section);
            closedGroups.push(group);
        }
    }

    // Other devices' folders join the open or closed window with the same name, or become their own closed window
    for (const { device, folder } of otherDeviceFolders) {
        const [name] = parseFolderTitle(folder.title);
        let group = [...openGroups, ...closedGroups].find(g => name && g.name === name);
        if (!group) {
            group = makeGroup(`o:${name || folder.id}`, name, {});
            closedGroups.push(group);
        }
        group.others.push({ device, folder });
        const section = makeSection(group, `On ${device}`, null);
        section.items = bookmarkItems(folder, section);
    }

    closedGroups.sort((a, b) => a.name.localeCompare(b.name));
    state.groups = [...openGroups, ...closedGroups];
    groupsByKey = new Map(state.groups.map(g => [g.key, g]));
    itemsByKey = new Map();
    for (const group of state.groups)
        for (const section of group.sections)
            for (const item of section.items)
                itemsByKey.set(item.key, item);
    for (const key of state.selected)
        if (!itemsByKey.has(key))
            state.selected.delete(key);
    if (!groupsByKey.has(state.activeGroupKey))
        state.activeGroupKey = `w:${state.currentWindowId}`;
}

/**
 * @param {string} key
 * @param {string} name
 * @param {Partial<Group>} props
 * @returns {Group}
 */
const makeGroup = (key, name, props) => ({ key, name, open: null, ownFolder: null, lsid: null, others: [], sections: [], ...props });

/**
 * @param {Group} group
 * @param {string?} label
 * @param {Section['target']} target
 * @returns {Section}
 */
function makeSection(group, label, target) {
    const section = { label, target, items: [], group };
    group.sections.push(section);
    return section;
}

/**
 * @param {Tab} tab
 * @param {Section} section
 * @returns {Item}
 */
const tabItem = (tab, section) => ({
    key: `t:${tab.id}`, kind: 'tab', id: tab.id, index: tab.index,
    title: tab.title || tab.url, url: deplaceholderize(tab.url), favIconUrl: tab.favIconUrl,
    pinned: tab.pinned, active: tab.active, discarded: tab.discarded, section,
});

/**
 * @param {BNode} folder
 * @param {Section} section
 * @returns {Item[]}
 */
const bookmarkItems = (folder, section) => (folder.children ?? []).filter(node => node.url).map(node => {
    const [title, props] = parseTitleJSON(node.title);
    return { key: `b:${node.id}`, kind: 'bm', id: node.id, index: node.index, title: title || node.url, url: node.url, pinned: !!props?.pinned, section };
});

/**
 * @param {string} title
 * @returns {[name: string, lsid: string?]}
 */
function parseFolderTitle(title) {
    const [name, parsed] = parseTitleJSON(title);
    return [name, typeof parsed?.lsid === 'string' ? parsed.lsid : null];
}

/** @param {Group} group @returns {Section?} */
const mainSection = group => group.sections.find(section => section.target) ?? null;
/** @param {Group} group @returns {number} */
const tabCount = group => (mainSection(group) ?? group.sections[0])?.items.length ?? 0; // Other devices' tabs are counted in their own subheadings
/** @param {Group} group @returns {string} */
const displayName = group => group.name || (group.open ? activeTabTitle(group) : '(unnamed)');
/** @param {Group} group @returns {string} */
const activeTabTitle = group => mainSection(group)?.items.find(item => item.active)?.title ?? '(unnamed window)';


// ─── Rendering ──────────────────────────────────────────────────────────────

/**
 * Tiny DOM builder. Text is always set as text (titles are untrusted).
 * @param {string} tag
 * @param {Object} [props]
 * @param {...(Node | string | null | false)} children
 * @returns {HTMLElement}
 */
function h(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null || value === false)
            continue;
        if (key === 'class')
            el.className = value;
        else if (key === 'dataset')
            Object.assign(el.dataset, value);
        else if (key === 'text')
            el.textContent = value;
        else
            el.setAttribute(key, value === true ? '' : value);
    }
    for (const child of children)
        if (child || child === 0)
            el.append(child);
    return el;
}

function render() {
    document.body.classList.toggle('wide', isWide());
    const query = state.query.toLowerCase();
    const visible = state.groups.map(group => ({ group, filter: filterGroup(group, query) })).filter(({ filter }) => filter);

    $nav.replaceChildren();
    $pane.replaceChildren();
    const open = visible.filter(({ group }) => group.open);
    const closed = visible.filter(({ group }) => !group.open);

    if (isWide()) {
        // Left: window list. Right: the selected window, or all search matches
        for (const [heading, list] of [['Open windows', open], ['Closed windows', closed]]) {
            if (!list.length)
                continue;
            $nav.append(h('div', { class: 'listHeading', text: heading }));
            for (const { group } of list)
                $nav.append(groupHeader(group, { nav: true }));
        }
        const shown = query ? visible : visible.filter(({ group }) => group.key === state.activeGroupKey);
        for (const { group, filter } of shown) {
            $pane.append(groupHeader(group, { title: true }), groupBody(group, filter));
        }
        if (!visible.length)
            $pane.append(h('p', { class: 'empty', text: query ? 'No tabs match.' : 'No windows.' }));
    } else {
        for (const [heading, list] of [['Open windows', open], ['Closed windows', closed]]) {
            if (!list.length)
                continue;
            $pane.append(h('div', { class: 'listHeading', text: heading }));
            for (const { group, filter } of list) {
                const expanded = query ? true : state.expanded.has(group.key);
                $pane.append(groupHeader(group, { expanded }));
                if (expanded)
                    $pane.append(groupBody(group, filter));
            }
        }
        if (!visible.length)
            $pane.append(h('p', { class: 'empty', text: query ? 'No tabs match.' : 'No windows.' }));
    }
    updateSelectionUI();
}

/**
 * Decide which rows of a group match the search. Returns null if the group should be hidden.
 * @param {Group} group
 * @param {string} query
 * @returns {Set<string>? | true} - true = show all rows
 */
function filterGroup(group, query) {
    if (!query || displayName(group).toLowerCase().includes(query))
        return true;
    const keys = new Set();
    for (const section of group.sections)
        for (const item of section.items)
            if (item.title.toLowerCase().includes(query) || item.url.toLowerCase().includes(query))
                keys.add(item.key);
    return keys.size ? keys : null;
}

/**
 * @param {Group} group
 * @param {{ nav?: boolean, title?: boolean, expanded?: boolean }} options
 * @returns {HTMLElement}
 */
function groupHeader(group, { nav, title, expanded } = {}) {
    const isCurrent = group.open?.id === state.currentWindowId;
    const classes = ['ghead', group.open ? 'open' : 'closed'];
    if (isCurrent) classes.push('current');
    if (group.open?.incognito) classes.push('private');
    if (expanded) classes.push('expanded');
    if (title) classes.push('title');
    if (nav && group.key === state.activeGroupKey) classes.push('active');

    const actions = h('span', { class: 'gactions' });
    if (!nav) {
        if (group.open && !isCurrent)
            actions.append(h('button', { type: 'button', dataset: { action: 'focusWindow' }, title: 'Switch to this window', text: 'Go' }));
        if (!group.open && (group.ownFolder || group.others.length))
            actions.append(h('button', { type: 'button', dataset: { action: 'reopen' }, title: 'Reopen this window', text: 'Open' }));
        if (!group.open && group.others.length && (group.ownFolder || group.others.length > 1))
            actions.append(h('button', { type: 'button', dataset: { action: 'reopenAll' }, title: 'Reopen with the tabs from every device', text: 'Open all devices' }));
        if (!group.open && group.ownFolder)
            actions.append(h('button', { type: 'button', class: 'danger', dataset: { action: 'deleteSaved' }, title: 'Delete this saved window', text: 'Delete' }));
    }

    const tags = [];
    if (group.open?.incognito) tags.push('private');
    if (!group.open && !group.ownFolder) tags.push(`on ${group.others.map(o => o.device).join(', ')}`);

    return h('div', { class: classes.join(' '), dataset: { group: group.key }, title: nav ? displayName(group) : null },
        h('span', { class: 'caret', text: '▸' }),
        h('span', { class: `gname${group.name ? '' : ' unnamed'}`, text: displayName(group), title: canRename(group) ? 'Double-click to rename' : null }),
        tags.length ? h('span', { class: 'tag', text: tags.join(' · ') }) : null,
        h('span', { class: 'gcount', text: String(tabCount(group)) }),
        actions,
    );
}

/**
 * @param {Group} group
 * @param {Set<string> | true} filter
 * @returns {HTMLElement}
 */
function groupBody(group, filter) {
    const body = h('div', { class: 'gbody', dataset: { group: group.key } });
    group.sections.forEach((section, i) => {
        const items = filter === true ? section.items : section.items.filter(item => filter.has(item.key));
        if (filter !== true && !items.length)
            return;
        if (section.label)
            body.append(h('div', { class: 'shead', text: `${section.label} · ${section.items.length}${section.target ? '' : ' · read-only'}` }));
        const $section = h('div', { class: 'section', dataset: { group: group.key, section: String(i) } });
        if (!items.length)
            $section.append(h('div', { class: 'empty', text: 'No tabs' }));
        for (const item of items)
            $section.append(itemRow(item));
        body.append($section);
    });
    return body;
}

/**
 * @param {Item} item
 * @returns {HTMLElement}
 */
function itemRow(item) {
    const classes = ['row', item.kind === 'bm' ? 'saved' : 'live'];
    if (item.active) classes.push('active');
    if (item.discarded) classes.push('discarded');
    if (state.selected.has(item.key)) classes.push('selected');
    const readOnly = !item.section.target;
    return h('div', { class: classes.join(' '), draggable: 'true', dataset: { key: item.key }, title: `${item.title}\n${item.url}` },
        favicon(item),
        item.pinned ? h('span', { class: 'pin', title: 'Pinned', text: '📌' }) : null,
        h('span', { class: 'title', text: item.title }),
        h('span', { class: 'host', text: hostOf(item.url) }),
        readOnly ? null : h('button', { type: 'button', class: 'x', dataset: { action: 'close' }, title: item.kind === 'tab' ? 'Close tab' : 'Remove saved tab', text: '×' }),
    );
}

/**
 * @param {Item} item
 * @returns {HTMLElement}
 */
function favicon(item) {
    const src = item.favIconUrl;
    if (src && (src.startsWith('https:') || src.startsWith('http:') || src.startsWith('data:image')))
        return h('img', { class: 'fav', src, alt: '' });
    const letter = (hostOf(item.url).replace(/^www\./, '')[0] || '•').toUpperCase();
    return h('span', { class: 'fav', text: letter, 'aria-hidden': 'true' });
}

/**
 * @param {string} url
 * @returns {string}
 */
function hostOf(url) {
    try {
        const { host, protocol } = new URL(url);
        return host || protocol.replace(':', '');
    } catch {
        return '';
    }
}

function updateSelectionUI() {
    for (const $row of document.querySelectorAll('.row'))
        $row.classList.toggle('selected', state.selected.has($row.dataset.key));
    const $closeSelected = $('closeSelected');
    $closeSelected.hidden = !state.selected.size;
    $closeSelected.textContent = `Close selected (${state.selected.size})`;
}


// ─── Refreshing ─────────────────────────────────────────────────────────────

let refreshTimer = 0;

function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 150);
}

async function refresh() {
    if (state.dragging || state.editing) {
        state.refreshPending = true;
        return;
    }
    state.refreshPending = false;
    const scrollTop = $pane.scrollTop;
    await load();
    render();
    $pane.scrollTop = scrollTop;
}

function flushPendingRefresh() {
    if (state.refreshPending)
        refresh();
}

for (const event of ['onCreated', 'onRemoved', 'onUpdated', 'onMoved', 'onAttached', 'onDetached', 'onActivated'])
    browser.tabs[event].addListener(scheduleRefresh);
for (const event of ['onCreated', 'onRemoved', 'onFocusChanged'])
    browser.windows[event].addListener(scheduleRefresh);
for (const event of ['onCreated', 'onRemoved', 'onChanged', 'onMoved'])
    browser.bookmarks[event].addListener(scheduleRefresh);
wideQuery.addEventListener('change', render);


// ─── Actions ────────────────────────────────────────────────────────────────

/**
 * Go to an item: switch to an open tab, or open a saved tab in the window this page is in.
 * @param {Item} item
 */
async function goTo(item) {
    if (item.kind === 'tab') {
        const { windowId } = item.section.target;
        await browser.tabs.update(item.id, { active: true });
        await browser.windows.update(windowId, { focused: true });
        return;
    }
    await browser.runtime.sendMessage({ type: 'mirrorOpenBookmarks', bookmarkIds: [item.id], windowId: state.currentWindowId, activate: true });
}

/**
 * Close tabs / remove saved tabs. Other devices' saved tabs are skipped.
 * @param {Item[]} items
 */
async function closeItems(items) {
    const tabIds = items.filter(item => item.kind === 'tab').map(item => item.id);
    const bookmarks = items.filter(item => item.kind === 'bm' && item.section.target);
    const skipped = items.filter(item => item.kind === 'bm' && !item.section.target).length;
    if (tabIds.length)
        await browser.tabs.remove(tabIds).catch(e => showStatus(`Could not close tabs: ${e.message}`));
    for (const { id } of bookmarks)
        await browser.bookmarks.remove(id).catch(() => {});
    for (const item of items)
        state.selected.delete(item.key);
    if (skipped)
        showStatus(`${skipped} tab(s) saved on another device were left alone. Remove them on that device.`);
    updateSelectionUI();
}

/**
 * @param {Group} group
 * @param {boolean} [allDevices]
 */
async function reopen(group, allDevices = false) {
    const folderIds = allDevices
        ? [group.ownFolder, ...group.others.map(o => o.folder)].filter(Boolean).map(f => f.id)
        : [(group.ownFolder ?? group.others[0].folder).id];
    showStatus(`Opening "${displayName(group)}"...`);
    await browser.runtime.sendMessage({ type: 'mirrorReopen', folderIds });
    hideStatus();
}

/**
 * @param {Group} group
 */
async function deleteSaved(group) {
    const count = mainSection(group)?.items.length ?? 0;
    if (!await confirmDialog(`Delete the saved window "${displayName(group)}" and its ${count} tab(s)? This can't be undone.`, 'Delete'))
        return;
    await browser.bookmarks.removeTree(group.ownFolder.id);
}

/** @param {Group} group @returns {boolean} */
const canRename = group => !!(group.open || group.ownFolder);

/**
 * @param {Group} group
 * @param {HTMLElement} $name
 */
function startRename(group, $name) {
    if (!canRename(group) || state.editing)
        return;
    state.editing = true;
    const $input = /** @type {HTMLInputElement} */ (h('input', { value: group.name, 'aria-label': 'Window name', placeholder: 'Name this window' }));
    $name.replaceChildren($input);
    $input.focus();
    $input.select();
    let done = false;
    const finish = async save => {
        if (done)
            return;
        done = true;
        if (save)
            await commitRename(group, $input.value).catch(e => showStatus(`Rename failed: ${e.message}`));
        state.editing = false;
        refresh();
    };
    $input.addEventListener('keydown', event => {
        if (event.key === 'Enter') finish(true);
        else if (event.key === 'Escape') finish(false);
        event.stopPropagation();
    });
    $input.addEventListener('blur', () => finish(true));
    $input.addEventListener('click', event => event.stopPropagation());
    $input.addEventListener('dblclick', event => event.stopPropagation());
}

/**
 * @param {Group} group
 * @param {string} value
 */
async function commitRename(group, value) {
    let name = Name.validify(value);
    if (name === group.name)
        return;
    if (group.open) {
        if (!name && group.ownFolder && !await confirmDialog(`Removing the name stops saving this window and deletes its saved folder. Continue?`, 'Remove name'))
            return;
        const nameMap = new Name.NameMap();
        for (const g of state.groups)
            if (g.open && g !== group)
                nameMap.set(g.open.id, g.name);
        name = nameMap.uniquify(name);
        await Name.save(group.open.id, name);
        await browser.runtime.sendMessage({ type: 'update', source: 'user', windowId: group.open.id, name });
        return;
    }
    if (!name)
        return;
    await browser.bookmarks.update(group.ownFolder.id, { title: `${name} ${JSON.stringify({ lsid: group.lsid })}` });
}


// ─── Selection and clicks ───────────────────────────────────────────────────

/** Keys of all rows currently on screen, in order. @returns {string[]} */
const visibleKeys = () => [...document.querySelectorAll('.row')].map($row => $row.dataset.key);

document.addEventListener('click', async event => {
    const $target = /** @type {HTMLElement} */ (event.target);
    const $action = $target.closest('[data-action]');
    const $row = $target.closest('.row');
    const $head = $target.closest('.ghead');

    if ($action && ($row || $head)) {
        const action = $action.dataset.action;
        if ($row) {
            const item = itemsByKey.get($row.dataset.key);
            if (action === 'close')
                return closeItems(state.selected.has(item.key) ? selectedItems() : [item]);
        }
        const group = groupsByKey.get($head?.dataset.group);
        if (!group)
            return;
        switch (action) {
            case 'focusWindow': return browser.windows.update(group.open.id, { focused: true });
            case 'reopen': return reopen(group);
            case 'reopenAll': return reopen(group, true);
            case 'deleteSaved': return deleteSaved(group);
        }
        return;
    }

    if ($row) {
        const key = $row.dataset.key;
        if (event.ctrlKey || event.metaKey) {
            state.selected.has(key) ? state.selected.delete(key) : state.selected.add(key);
            state.lastClickedKey = key;
            return updateSelectionUI();
        }
        if (event.shiftKey && state.lastClickedKey) {
            const keys = visibleKeys();
            const [a, b] = [keys.indexOf(state.lastClickedKey), keys.indexOf(key)].sort((x, y) => x - y);
            if (a !== -1)
                keys.slice(a, b + 1).forEach(k => state.selected.add(k));
            return updateSelectionUI();
        }
        state.selected.clear();
        state.lastClickedKey = key;
        updateSelectionUI();
        return goTo(itemsByKey.get(key));
    }

    if ($head && !$target.closest('input')) {
        const key = $head.dataset.group;
        if (isWide()) {
            if ($head.closest('#nav')) {
                state.activeGroupKey = key;
                render();
            }
            return;
        }
        state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key);
        saveExpanded();
        render();
    }
});

document.addEventListener('dblclick', event => {
    const $name = /** @type {HTMLElement} */ (event.target).closest('.gname');
    const $head = $name?.closest('.ghead');
    if ($head)
        startRename(groupsByKey.get($head.dataset.group), $name);
});

document.addEventListener('keydown', event => {
    if (event.target instanceof HTMLInputElement && event.target !== $search)
        return;
    if (event.key === 'Delete' && state.selected.size && event.target !== $search)
        closeItems(selectedItems());
    else if (event.key === 'Escape') {
        if (state.selected.size) {
            state.selected.clear();
            updateSelectionUI();
        } else if ($search.value) {
            $search.value = '';
            state.query = '';
            render();
        }
    }
});

$search.addEventListener('input', () => {
    state.query = $search.value.trim();
    render();
});
$('closeSelected').addEventListener('click', () => closeItems(selectedItems()));
$('openPage').addEventListener('click', () => browser.runtime.sendMessage({ type: 'openManager' }));
$('openSidebar').addEventListener('click', () => browser.sidebarAction.open().catch(() => {}));

/** @returns {Item[]} */
const selectedItems = () => [...state.selected].map(key => itemsByKey.get(key)).filter(Boolean);


// ─── Drag and drop ──────────────────────────────────────────────────────────

const DRAG_TYPE = 'application/x-live-sessions';
/** @type {Item[]} */ let dragItems = [];
/** @type {HTMLElement?} */ let $dropMarker = null;

document.addEventListener('dragstart', event => {
    const $row = /** @type {HTMLElement} */ (event.target).closest?.('.row');
    if (!$row)
        return;
    const item = itemsByKey.get($row.dataset.key);
    dragItems = state.selected.has(item.key) ? selectedItems() : [item];
    // Keep on-screen order
    const order = visibleKeys();
    dragItems.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
    state.dragging = true;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(DRAG_TYPE, dragItems.map(i => i.key).join(','));
    event.dataTransfer.setData('text/uri-list', dragItems.map(i => i.url).join('\n'));
});

document.addEventListener('dragend', () => {
    state.dragging = false;
    dragItems = [];
    clearDropMarker();
    flushPendingRefresh();
});

document.addEventListener('dragover', event => {
    if (!dragItems.length)
        return;
    const drop = dropTargetAt(event);
    clearDropMarker();
    if (!drop)
        return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    $dropMarker = drop.$marker;
    $dropMarker.classList.add(drop.markerClass);
});

document.addEventListener('drop', async event => {
    if (!dragItems.length)
        return;
    const drop = dropTargetAt(event);
    clearDropMarker();
    if (!drop)
        return;
    event.preventDefault();
    const items = dragItems;
    dragItems = [];
    state.dragging = false;
    await moveItems(items, drop.section, drop.index).catch(e => showStatus(`Move failed: ${e.message}`));
    state.selected.clear();
    refresh();
});

function clearDropMarker() {
    $dropMarker?.classList.remove('dropBefore', 'dropAfter', 'dropInto');
    $dropMarker = null;
}

/**
 * Work out where a drop would land. Read-only sections (other devices) can't be dropped into.
 * @param {DragEvent} event
 * @returns {{ section: Section, index: number, $marker: HTMLElement, markerClass: string }?}
 */
function dropTargetAt(event) {
    const $target = /** @type {HTMLElement} */ (event.target);
    const $row = $target.closest?.('.row');
    if ($row) {
        const item = itemsByKey.get($row.dataset.key);
        if (!item?.section.target)
            return null;
        const rect = $row.getBoundingClientRect();
        const before = event.clientY < rect.top + rect.height / 2;
        return { section: item.section, index: item.index + (before ? 0 : 1), $marker: $row, markerClass: before ? 'dropBefore' : 'dropAfter' };
    }
    const $section = $target.closest?.('.section');
    if ($section) {
        const section = groupsByKey.get($section.dataset.group)?.sections[+$section.dataset.section];
        return section?.target ? { section, index: -1, $marker: $section, markerClass: 'dropInto' } : null;
    }
    const $head = $target.closest?.('.ghead');
    if ($head) {
        const group = groupsByKey.get($head.dataset.group);
        const section = group && mainSection(group);
        return section ? { section, index: -1, $marker: $head, markerClass: 'dropInto' } : null;
    }
    return null;
}

/**
 * Move rows into a section at an index (-1 = end).
 * - Into an open window: tabs move; saved tabs open there (and are removed from this device's folder).
 * - Into a closed window: tabs are saved there and closed; saved tabs move (or are copied from other devices).
 * @param {Item[]} items
 * @param {Section} section
 * @param {number} index
 */
async function moveItems(items, section, index) {
    const target = section.target;
    const sameContainer = item => item.section.target &&
        (target.type === 'window' ? item.section.target.windowId === target.windowId : item.section.target.folderId === target.folderId);
    // Moving down within the same window/folder: account for the moved rows leaving their old places
    if (index >= 0)
        index -= items.filter(item => sameContainer(item) && item.index < index).length;

    const tabs = items.filter(item => item.kind === 'tab');
    const saved = items.filter(item => item.kind === 'bm');

    if (target.type === 'window') {
        if (tabs.length) {
            try {
                await browser.tabs.move(tabs.map(t => t.id), { windowId: target.windowId, index });
            } catch (e) {
                showStatus('Tabs can’t move between private and normal windows.');
                return;
            }
            if (index >= 0)
                index += tabs.length;
        }
        if (saved.length) {
            await browser.runtime.sendMessage({ type: 'mirrorOpenBookmarks', bookmarkIds: saved.map(b => b.id), windowId: target.windowId, index });
            for (const item of saved)
                if (item.section.target) // This device's: it now lives as a tab
                    await browser.bookmarks.remove(item.id).catch(() => {});
        }
        return;
    }

    // Into a closed window's folder
    let position = index;
    const next = () => position >= 0 ? position++ : undefined;
    for (const item of items) {
        if (item.kind === 'bm' && item.section.target) {
            await browser.bookmarks.move(item.id, { parentId: target.folderId, index: next() });
        } else {
            await browser.bookmarks.create({ parentId: target.folderId, index: next(), title: item.title, url: item.url });
        }
    }
    if (tabs.length)
        await browser.tabs.remove(tabs.map(t => t.id));
}


// ─── Status and dialog ──────────────────────────────────────────────────────

let statusTimer = 0;

/** @param {string} text */
function showStatus(text) {
    const $status = $('status');
    $status.textContent = text;
    $status.hidden = false;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(hideStatus, 5000);
}
function hideStatus() {
    $('status').hidden = true;
}

/**
 * In-page confirm (window.confirm() is not available in the sidebar).
 * @param {string} text
 * @param {string} okLabel
 * @returns {Promise<boolean>}
 */
function confirmDialog(text, okLabel) {
    const $dialog = $('dialog');
    $('dialogText').textContent = text;
    $('dialogOk').textContent = okLabel;
    $dialog.hidden = false;
    $('dialogCancel').focus();
    return new Promise(resolve => {
        const close = result => {
            $dialog.hidden = true;
            $('dialogOk').onclick = $('dialogCancel').onclick = null;
            resolve(result);
        };
        $('dialogOk').onclick = () => close(true);
        $('dialogCancel').onclick = () => close(false);
    });
}


// ─── Expanded state (per viewer convenience) ────────────────────────────────

/** @returns {string[]} */
function readExpanded() {
    try {
        return JSON.parse(localStorage.getItem(EXPANDED_KEY)) ?? [];
    } catch {
        return [];
    }
}
function saveExpanded() {
    try {
        localStorage.setItem(EXPANDED_KEY, JSON.stringify([...state.expanded]));
    } catch {}
}


// ─── Start ──────────────────────────────────────────────────────────────────

await load();
if (!state.expanded.size)
    state.expanded.add(`w:${state.currentWindowId}`); // First run: show this window's tabs
render();
