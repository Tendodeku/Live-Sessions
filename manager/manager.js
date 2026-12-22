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
import { folderTitle, parseFolderTitle, snoozePresets, formatWhen, toLocalInput, NOTE_MAX } from '../sessions.js';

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
 * @property {boolean} [audible] - Playing sound (open tabs)
 * @property {boolean} [muted]
 * @property {string} [cookieStoreId] - Container of an open tab
 * @property {string} [container] - Container name kept with a saved tab
 * @property {string} [rawUrl] - The tab's own address (before undoing Winger's placeholder page)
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
 * @property {boolean} stashed - Put away with Stash (listed under "Stashed" rather than "Closed")
 * @property {import('../sessions.js').FolderMeta} meta - Note, snooze, and whether it was kept unnamed
 * @property {import('../background/history.js').LooseWindow?} loose - An unnamed closed window (not in bookmarks)
 * @property {number} lastUsed - Time the window was last used (open) or its saved tabs last changed (closed)
 * @property {BNode?} importFolder - A folder Live Sessions didn't make, waiting to be set up
 * @property {string?} importedFrom - Title of the folder it was found in, if not this device's folder or Live Sessions itself
 */
/** @typedef {'open' | 'imported' | 'closed' | 'stashed'} Category */
/** @typedef {Category | 'bin'} Section - A list in the sidebar (window categories, and the Recycle bin) */
/** @typedef {'custom' | 'name' | 'recent' | 'tabs'} SortMode */

/** Where this runs: the toolbar panel (compact), the sidebar, or the full page (roomiest). Same features in all three. */
const MODE = document.body.dataset.mode === 'panel' ? 'panel' : location.hash === '#page' ? 'page' : 'sidebar';
const IS_PAGE = MODE === 'page';
const IS_PANEL = MODE === 'panel';
document.body.classList.add(MODE);
/** The toolbar panel closes once you've gone somewhere. */
const doneInPanel = () => { if (IS_PANEL) window.close(); };
const wideQuery = matchMedia('(min-width: 760px)');
const isWide = () => IS_PAGE && wideQuery.matches;

const $ = id => document.getElementById(id);
const $search = /** @type {HTMLInputElement} */ ($('search'));
const $sort = /** @type {HTMLSelectElement} */ ($('sort'));
const $nav = $('nav');
const $pane = $('pane');

const EXPANDED_KEY = 'liveSessions.expanded';
const ORDER_KEY = 'liveSessions.order';
const SORT_KEY = 'liveSessions.sort';
const SORT_MODES = ['custom', 'name', 'recent', 'tabs'];
const STALE_MS = 90 * 24 * 60 * 60 * 1000;

const state = {
    /** @type {Group[]} */ groups: [],
    /** @type {WindowId?} */ currentWindowId: null,
    query: '',
    /** @type {Set<string>} */ selected: new Set(),
    /** Selected windows (group keys), for acting on several at once. @type {Set<string>} */ selectedGroups: new Set(),
    /** Other computers' tab lists the user unfolded (group key + label). @type {Set<string>} */ openOthers: new Set(),
    /** @type {string?} */ lastClickedGroup: null,
    /** @type {string?} */ chosenKey: null, // The window a click selected (highlighted; F2 renames it)
    /** @type {string?} */ lastClickedKey: null,
    /** @type {Set<string>} */ expanded: new Set(readExpanded()),
    /** @type {string?} */ activeGroupKey: null,
    dragging: false,
    editing: false,
    refreshPending: false,
    allowPrivate: false,
    /** @type {SortMode} */ sort: readSort(),
    /** Custom window order (order keys), set by dragging windows. @type {string[]} */ order: readOrder(),
    /** Saved windows deleted on this device, kept for 30 days. @type {import('../background/history.js').DeletedWindow[]} */ trash: [],
    trashOpen: false,
    /** When this device's closed windows were closed (lsid → ms). @type {Object<string, number>} */ closedTimes: {},
    /** Closed windows unused this many days go to the Recycle bin (0 = never). */ expireDays: 14,
    /** @type {Section[]} */ sectionOrder: ['open', 'imported', 'stashed', 'closed', 'bin'],
    /** Unnamed closed windows, kept on this device (not in bookmarks). @type {import('../background/history.js').LooseWindow[]} */ loose: [],
    /** The Recycle bin keeps windows this many days (0 = until emptied). */ binDays: 30,
    /** Stashed windows go to the Recycle bin after this many days (0 = never). */ stashDays: 0,
    /** Colours picked for windows (order key → colour), for the Window colours look. @type {Object<string, string>} */ windowColors: {},
    /** Firefox containers by cookieStoreId and by `name:<name>`. @type {Map<string, { name: string, colorCode: string }>} */ containers: new Map(),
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
    state.trash = await browser.runtime.sendMessage({ type: 'historyTrash' }).catch(() => []) ?? [];
    const [closed, { section_order, window_colors }] = await Promise.all([
        browser.runtime.sendMessage({ type: 'historyClosedTimes' }).catch(() => null),
        browser.storage.local.get(['section_order', 'window_colors']).catch(() => ({})),
    ]);
    state.closedTimes = closed?.times ?? {};
    state.expireDays = closed?.days ?? 14;
    state.loose = closed?.loose ?? [];
    state.binDays = closed?.binDays ?? 30;
    state.stashDays = closed?.stashDays ?? 0;
    state.sectionOrder = cleanSectionOrder(section_order);
    state.windowColors = window_colors && typeof window_colors === 'object' ? window_colors : {};
    const identities = await browser.contextualIdentities?.query({}).catch(() => []) ?? [];
    state.containers = new Map(identities.flatMap(c => [[c.cookieStoreId, c], [`name:${c.name}`, c]]));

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
        const lastUsed = Math.max(0, ...window.tabs.map(tab => tab.lastAccessed ?? 0));
        const group = makeGroup(`w:${window.id}`, name, { open: window, lsid, lastUsed });
        const section = makeSection(group, null, { type: 'window', windowId: window.id });
        section.items = window.tabs.map(tab => tabItem(tab, section));
        openGroups.push(group);
        if (lsid)
            openByLsid.set(lsid, group);
    });

    // Saved folders: Live Sessions / <device> / <window>
    // Folders Live Sessions didn't make (no lsid, e.g. copied from Winger or Tab Stash) are listed under "Needs setup".
    /** @type {{ device: string, folder: BNode }[]} */ const otherDeviceFolders = [];
    /** @type {Group[]} */ const importedGroups = [];
    const addImported = (folder, where) => {
        const [name] = parseFolderTitle(folder.title);
        const group = makeGroup(`i:${folder.id}`, name, { importFolder: folder, importedFrom: where, lastUsed: folderTime(folder) });
        const section = makeSection(group, null, { type: 'folder', folderId: folder.id });
        section.items = bookmarkItems(folder, section);
        importedGroups.push(group);
    };
    for (const device of root?.children ?? []) {
        if (device.type !== 'folder')
            continue;
        const isOwn = device.id === info.deviceFolderId;
        if (!isOwn && device.children?.some(node => node.url)) {
            addImported(device, null); // A window's folder dropped straight into Live Sessions
            continue;
        }
        for (const folder of device.children ?? []) {
            if (folder.type !== 'folder')
                continue;
            const [name, lsid, stashed, meta] = parseFolderTitle(folder.title);
            if (!lsid) {
                addImported(folder, isOwn ? null : device.title);
                continue;
            }
            if (!isOwn) {
                otherDeviceFolders.push({ device: device.title, folder });
                continue;
            }
            const openGroup = lsid && openByLsid.get(lsid);
            if (openGroup) {
                openGroup.ownFolder = folder; // Window is open; its live tabs are shown instead
                openGroup.meta = { keep: meta.keep };
                continue;
            }
            const group = makeGroup(`f:${folder.id}`, name, { ownFolder: folder, lsid, stashed, meta, lastUsed: folderTime(folder) });
            const section = makeSection(group, null, { type: 'folder', folderId: folder.id });
            section.items = bookmarkItems(folder, section);
            closedGroups.push(group);
        }
    }

    // Unnamed windows that were closed: kept on this device, not in bookmarks
    for (const entry of state.loose) {
        const group = makeGroup(`u:${entry.id}`, entry.name, { loose: entry, meta: { unnamed: true }, lastUsed: entry.time });
        const section = makeSection(group, null, null);
        section.items = flatLinks(entry.children).map((link, i) => {
            const [title, props] = parseTitleJSON(link.title);
            return { key: `u:${entry.id}:${i}`, kind: 'link', id: null, index: i, title: title || link.url, url: link.url, rawTitle: link.title, pinned: !!props?.pinned, container: props?.container, section };
        });
        closedGroups.push(group);
    }

    // Other devices' folders join the open or closed window with the same name, or become their own closed window
    for (const { device, folder } of otherDeviceFolders) {
        const [name, , stashed, meta] = parseFolderTitle(folder.title);
        let group = [...openGroups, ...closedGroups].find(g => name && g.name === name && !g.meta.unnamed);
        if (!group) {
            group = makeGroup(`o:${name || folder.id}`, name, { stashed, meta: { note: meta.note, until: meta.until } });
            closedGroups.push(group);
        } else if (!group.open && !group.ownFolder) {
            group.stashed &&= stashed; // A window only on other devices is stashed if every device stashed it
        }
        if (!group.open)
            group.lastUsed = Math.max(group.lastUsed, folderTime(folder));
        group.others.push({ device, folder });
        const section = makeSection(group, `On ${device}`, null);
        section.items = bookmarkItems(folder, section);
    }

    state.groups = [...openGroups, ...importedGroups, ...closedGroups];
    groupsByKey = new Map(state.groups.map(g => [g.key, g]));
    itemsByKey = new Map();
    for (const group of state.groups)
        for (const section of group.sections)
            for (const item of section.items)
                itemsByKey.set(item.key, item);
    for (const key of state.selected)
        if (!itemsByKey.has(key))
            state.selected.delete(key);
    for (const key of state.selectedGroups)
        if (!groupsByKey.has(key))
            state.selectedGroups.delete(key);
    if (!groupsByKey.has(state.activeGroupKey))
        state.activeGroupKey = `w:${state.currentWindowId}`;
}

/**
 * @param {string} key
 * @param {string} name
 * @param {Partial<Group>} props
 * @returns {Group}
 */
const makeGroup = (key, name, props) => ({ key, name, open: null, ownFolder: null, lsid: null, others: [], sections: [], stashed: false, meta: {}, loose: null, lastUsed: 0, importFolder: null, importedFrom: null, ...props });

/**
 * @param {import('../background/history.js').BookmarkData[]} children
 * @returns {{ title: string, url: string }[]}
 */
const flatLinks = children => children.flatMap(child => child.url ? [{ title: child.title, url: child.url }] : flatLinks(child.children ?? []));

/** @param {BNode} folder @returns {number} */
const folderTime = folder => folder.dateGroupModified ?? folder.dateAdded ?? 0;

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
    audible: tab.audible, muted: tab.mutedInfo?.muted, cookieStoreId: tab.cookieStoreId, rawUrl: tab.url,
});

/**
 * @param {BNode} folder
 * @param {Section} section
 * @returns {Item[]}
 */
const bookmarkItems = (folder, section) => (folder.children ?? []).filter(node => node.url).map(node => {
    const [title, props] = parseTitleJSON(node.title);
    return { key: `b:${node.id}`, kind: 'bm', id: node.id, index: node.index, title: title || node.url, url: node.url, rawTitle: node.title, pinned: !!props?.pinned, container: props?.container, section };
});

/** @param {Group} group @returns {Category} */
const categoryOf = group => group.open ? 'open' : group.importFolder ? 'imported' : group.stashed ? 'stashed' : 'closed';
/** @param {Group} group @returns {boolean} */
const isMinimized = group => group.open?.state === 'minimized';
const HEADINGS = { open: 'Open windows', imported: 'Needs setup', stashed: 'Stashed windows', closed: 'Closed windows', bin: 'Recycle bin' };
const DEFAULT_SECTION_ORDER = /** @type {Section[]} */ (['open', 'imported', 'stashed', 'closed', 'bin']);
/** @returns {[Category, string][]} Window sections in the order the user chose (the Recycle bin is placed separately) */
const categoryHeadings = () => /** @type {[Category, string][]} */ (state.sectionOrder.filter(c => c !== 'bin').map(category => [category, HEADINGS[category]]));
/**
 * @param {any} order
 * @returns {Category[]} A valid order: every section once
 */
function cleanSectionOrder(order) { // @returns Section[]
    const known = Array.isArray(order) ? order.filter((c, i) => c in HEADINGS && order.indexOf(c) === i) : [];
    return [...known, ...DEFAULT_SECTION_ORDER.filter(c => !known.includes(c))];
}

/**
 * Key that identifies a window in the custom order, stable across restarts where possible.
 * @param {Group} group
 * @returns {string}
 */
const orderKey = group => group.loose ? `u:${group.loose.id}` : group.lsid ? `l:${group.lsid}` : group.open ? `w:${group.open.id}` : group.importFolder ? `i:${group.importFolder.id}` : `n:${group.name}`;

/**
 * Groups of one category, in the chosen sort order.
 * @param {Category} category
 * @returns {Group[]}
 */
function sortedGroups(category) {
    const groups = state.groups.filter(group => categoryOf(group) === category);
    // Base order: open windows by age, closed ones by name
    groups.sort(category === 'open' ? (a, b) => a.open.id - b.open.id : (a, b) => a.name.localeCompare(b.name));
    const sorted = sortGroups(groups);
    // Minimized windows go last among open windows, in the same order
    return category === 'open' ? [...sorted.filter(g => !isMinimized(g)), ...sorted.filter(isMinimized)] : sorted;
}

/**
 * @param {Group[]} groups
 * @returns {Group[]}
 */
function sortGroups(groups) {
    switch (state.sort) {
        case 'name':
            return groups.sort((a, b) => (!a.name - !b.name) || displayName(a).localeCompare(displayName(b), undefined, { numeric: true }));
        case 'recent':
            return groups.sort((a, b) => b.lastUsed - a.lastUsed);
        case 'tabs':
            return groups.sort((a, b) => tabCount(b) - tabCount(a));
        default: {
            const rank = new Map(state.order.map((key, i) => [key, i]));
            const rankOf = group => rank.get(orderKey(group)) ?? Infinity;
            return groups.sort((a, b) => {
                const [ra, rb] = [rankOf(a), rankOf(b)];
                return ra === rb ? 0 : ra < rb ? -1 : 1; // Unranked (new) windows keep their base order, at the end
            });
        }
    }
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

/**
 * A small "Minimized" label above the first minimized window, inside Open windows.
 * @param {HTMLElement} $box
 * @param {Group} group
 * @param {{ group: Group }[]} list
 */
function appendMinimizedLabel($box, group, list) {
    if (isMinimized(group) && list.find(entry => isMinimized(entry.group))?.group === group)
        $box.append(h('div', { class: 'subHeading', text: 'Minimized' }));
}

function render() {
    // Redrawing replaces every element: remember what had the keyboard focus, to give it back afterwards
    const $focused = /** @type {HTMLElement?} */ (document.activeElement?.closest?.('#main .row, #main .ghead[tabindex="0"]'));
    const focusSelector = $focused && ($focused.classList.contains('row')
        ? `.row[data-key="${CSS.escape($focused.dataset.key)}"]`
        : `${$focused.closest('#nav') ? '#nav' : '#pane'} .ghead[data-group="${CSS.escape($focused.dataset.group)}"]`);
    document.body.classList.toggle('wide', isWide());
    if (IS_PANEL) renderHere();
    $sort.value = state.sort;
    const query = state.query.toLowerCase();
    /** @type {[Section, string, { group: Group, filter: Set<string> | true }[]][]} */
    const lists = state.sectionOrder.map(category => [category, HEADINGS[category], category === 'bin' ? [] :
        sortedGroups(category).map(group => ({ group, filter: filterGroup(group, query) })).filter(({ filter }) => filter)]);
    const visible = lists.flatMap(([, , list]) => list);

    $nav.replaceChildren();
    $pane.replaceChildren();
    renderStrip();

    if (isWide()) {
        // Left: window list. Right: the selected window, or all search matches
        for (const [category, heading, list] of lists) {
            if (category === 'bin') {
                if (!query) $nav.append(listBox(category, trashBlock()));
                continue;
            }
            if (!list.length && (query || category === 'imported'))
                continue;
            const $box = listBox(category, listHeading(category, heading, undefined, list));
            if (!list.length)
                $box.append(h('div', { class: 'emptySection', text: EMPTY_TEXT[category] }));
            for (const { group } of list) {
                appendMinimizedLabel($box, group, list);
                $box.append(groupHeader(group, { nav: true }));
            }
            $nav.append($box);
        }
        const shown = query ? visible : visible.filter(({ group }) => group.key === state.activeGroupKey);
        for (const { group, filter } of shown) {
            $pane.append(groupHeader(group, { title: true }), h('div', { class: 'gsummary', text: groupSummary(group) }), groupBody(group, filter));
        }
        if (!visible.length)
            $pane.append(h('p', { class: 'empty', text: query ? 'No tabs match.' : 'No windows.' }));
    } else {
        for (const [category, heading, list] of lists) {
            if (category === 'bin') {
                if (!query) $pane.append(listBox(category, trashBlock()));
                continue;
            }
            if (!list.length && (query || category === 'imported'))
                continue;
            const $box = listBox(category, listHeading(category, heading, undefined, list));
            if (!list.length)
                $box.append(h('div', { class: 'emptySection', text: EMPTY_TEXT[category] }));
            for (const { group, filter } of list) {
                appendMinimizedLabel($box, group, list);
                const expanded = query ? true : state.expanded.has(group.key);
                $box.append(groupHeader(group, { expanded }));
                if (expanded)
                    $box.append(groupBody(group, filter));
            }
            $pane.append($box);
        }
        if (!visible.length)
            $pane.append(h('p', { class: 'empty', text: query ? 'No tabs match.' : 'No windows.' }));
    }
    updateSelectionUI();
    if (focusSelector)
        /** @type {HTMLElement?} */ (document.querySelector(focusSelector))?.focus({ preventScroll: true });
}

/**
 * One line about a window, under its name in the full page: tabs, state, other computers, last use.
 * @param {Group} group
 * @returns {string}
 */
function groupSummary(group) {
    return [shortSummary(group), ...summaryExtras(group)].join(' · ');
}

/**
 * The short form, under each window's name in the Roomy look: tabs and state.
 * @param {Group} group
 * @returns {string}
 */
function shortSummary(group) {
    const count = tabCount(group);
    const where = group.open?.id === state.currentWindowId ? 'you are here' : dotTitle(group).toLowerCase();
    return `${count} tab${count === 1 ? '' : 's'} · ${where}`;
}

/**
 * @param {Group} group
 * @returns {string[]}
 */
function summaryExtras(group) {
    const parts = [];
    if (group.others.length)
        parts.push(`also on ${group.others.map(o => o.device).join(', ')}`);
    if (group.lastUsed && !(group.open?.id === state.currentWindowId))
        parts.push(`${group.open ? 'used' : 'changed'} ${timeAgo(group.lastUsed)}`);
    return parts;
}

/**
 * One list (its heading and windows), so the "Soft panels" look can box it.
 * @param {Section} category
 * @param {Node} first
 */
const listBox = (category, first) => h('div', { class: 'listBox', dataset: { list: category } }, first);

const EMPTY_TEXT = { open: 'No open windows', stashed: 'Nothing stashed. Stash a window to keep it for later.', closed: 'Windows you close show up here.', imported: '' };

/**
 * A section heading. Drag it to put the sections in another order; ⇅ opens the order dialog.
 * @param {Section} category
 * @param {string | Node} heading
 * @param {Node} [lead] - Shown before the heading text (the Recycle bin's toggle)
 * @returns {HTMLElement}
 */
function listHeading(category, heading, lead, list) {
    const hint = category === 'closed' ? (state.expireDays > 0 ? `Closed windows are kept for ${state.expireDays} days after you last use them, then go to the Recycle bin.` : 'Closed windows are kept until you delete them.')
        : category === 'stashed' ? (state.stashDays > 0 ? `Windows you put away on purpose, kept ${state.stashDays} days after you stash them; a snoozed one comes back by itself.` : 'Windows you put away on purpose. They stay until you delete them; a snoozed one comes back by itself.')
        : category === 'bin' ? (state.binDays > 0 ? `Deleted and expired windows, kept ${state.binDays} days.` : 'Deleted and expired windows, kept until you empty the bin.') : null;
    const $order = h('button', { type: 'button', class: 'secOrder', title: 'Change the order of the lists (or drag a heading)', 'aria-label': 'Change the order of the lists', text: '⇅' });
    $order.addEventListener('click', event => { event.stopPropagation(); sectionOrderDialog(); });
    const windows = list?.length ?? 0;
    const tabs = list?.reduce((n, { group }) => n + tabCount(group), 0) ?? 0;
    const $count = list && windows ? h('span', { class: 'secCount', text: `${windows} window${windows === 1 ? '' : 's'} · ${tabs} tab${tabs === 1 ? '' : 's'}` }) : null;
    return h('div', { class: 'listHeading', draggable: 'true', dataset: { category }, title: hint },
        lead ?? null, h('span', { class: 'secText', text: heading }), $count, $order);
}

/**
 * The Recycle bin: saved windows deleted on this device, and closed windows that expired.
 * @returns {HTMLElement}
 */
function trashBlock() {
    const $toggle = h('button', { type: 'button', class: 'trashToggle', 'aria-expanded': String(state.trashOpen), text: `${state.trashOpen ? '▾' : '▸'} ${HEADINGS.bin} · ${state.trash.length}` });
    $toggle.addEventListener('click', () => { state.trashOpen = !state.trashOpen; render(); });
    const $block = h('div', { class: 'trash' }, listHeading('bin', '', $toggle));
    if (!state.trashOpen)
        return $block;
    if (!state.trash.length)
        $block.append(h('div', { class: 'emptySection', text: 'The Recycle bin is empty.' }));
    if (state.trash.length) {
        const $empty = h('button', { type: 'button', class: 'emptyBin', text: 'Empty Recycle bin' });
        $empty.addEventListener('click', emptyBin);
        $block.append(h('div', { class: 'binBar' }, h('span', { class: 'tag', text: state.binDays > 0 ? `Kept ${state.binDays} days` : 'Kept until emptied' }), $empty));
    }
    for (const entry of state.trash) {
        const count = countBookmarks(entry.children);
        const $restore = h('button', { type: 'button', title: 'Put it back under Closed windows', text: 'Restore' });
        const $forget = h('button', { type: 'button', class: 'more', title: 'Delete forever', 'aria-label': 'Delete forever', text: '✕' });
        $restore.addEventListener('click', () => runBg({ type: 'historyRestoreDeleted', id: entry.id }, `Restored "${entry.name}"`));
        $forget.addEventListener('click', async () => {
            if (await confirmDialog(`Delete "${entry.name}" forever? This can't be undone.`, 'Delete forever'))
                runBg({ type: 'historyForget', id: entry.id });
        });
        $block.append(h('div', { class: 'trashRow', title: `Deleted ${new Date(entry.time).toLocaleString()}` },
            h('span', { class: 'gname', text: entry.name || '(unnamed)' }),
            h('span', { class: 'tag', text: `${count} tab(s) · ${timeAgo(entry.time)}` }),
            h('span', { class: 'gactions' }, $restore, $forget)));
    }
    return $block;
}

/**
 * @param {{ url?: string, children?: any[] }[]} nodes
 * @returns {number}
 */
const countBookmarks = nodes => nodes.reduce((n, node) => n + (node.url ? 1 : countBookmarks(node.children ?? [])), 0);

/**
 * @param {number} time
 * @returns {string} e.g. "5 min ago", "3 days ago"
 */
function timeAgo(time) {
    const minutes = Math.round((Date.now() - time) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.round(hours / 24);
    if (days < 60) return `${days} day${days === 1 ? '' : 's'} ago`;
    return `${Math.round(days / 30)} months ago`;
}

/**
 * Send a request to the background, show `done` (or the error) in the status bar, and refresh.
 * @param {Object} message
 * @param {string | ((result: any) => string)} [done]
 * @returns {Promise<any>}
 */
async function runBg(message, done) {
    try {
        const result = await browser.runtime.sendMessage(message);
        if (done)
            showStatus(typeof done === 'function' ? done(result) : done);
        scheduleRefresh();
        return result;
    } catch (e) {
        showStatus(e.message);
        return null;
    }
}

/**
 * Decide which rows of a group match the search. Returns null if the group should be hidden.
 * @param {Group} group
 * @param {string} query
 * @returns {Set<string>? | true} - true = show all rows
 */
function filterGroup(group, query) {
    if (!query || displayName(group).toLowerCase().includes(query) || group.meta.note?.toLowerCase().includes(query))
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
    const classes = ['ghead', categoryOf(group)];
    if (isCurrent) classes.push('current');
    if (group.open?.incognito) classes.push('private');
    if (expanded) classes.push('expanded');
    if (title) classes.push('title');
    if (nav && group.key === state.activeGroupKey) classes.push('active');

    const actions = h('span', { class: 'gactions' });
    if (!nav && !title && !isCurrent && !group.loose && (group.open ? group.open.incognito === currentIsPrivate() : group.ownFolder && !currentIsPrivate())) {
        actions.append(group.open
            ? iconButton('moveTabHere', 'move', 'Move this tab to this window (you stay here)', 'quick')
            : iconButton('moveTabHere', 'move', 'Save this tab into this window (it closes here)', 'quick'));
        actions.append(group.open
            ? iconButton('moveTabAndGo', 'moveGo', 'Move this tab to this window and go there with it', 'quick')
            : iconButton('moveTabAndGo', 'moveGo', 'Save this tab into this window and open the window', 'quick'));
    }
    if (!nav) {
        if (group.open && !isCurrent)
            actions.append(iconButton('focusWindow', 'go', 'Switch to this window'));
        if (!group.open && (group.ownFolder || group.others.length || group.loose))
            actions.append(iconButton('reopen', 'open', group.stashed ? 'Open this stashed window' : 'Reopen this window'));
        if (group.importFolder)
            actions.append(h('button', { type: 'button', class: 'setup', dataset: { action: 'setup' }, title: 'Name this folder and turn it into a saved window', text: 'Set up' }));
    }
    actions.append(h('button', { type: 'button', class: 'more', dataset: { action: 'menu' }, title: 'More actions', 'aria-haspopup': 'menu', text: '⋯' }));

    const tags = [];
    if (group.open?.incognito) tags.push('private');
    if (group.importFolder) tags.push(group.importedFrom ? `in ${group.importedFrom}` : 'not set up');
    else if (!group.open && !group.ownFolder && !group.loose) tags.push(`on ${group.others.map(o => o.device).join(', ')}`);
    if (group.stashed && group.meta.until)
        tags.push(`⏰ back ${formatWhen(group.meta.until)}`);
    const left = expiresIn(group);
    if (left !== null && left <= 3)
        tags.push(left < 1 ? 'goes today' : `goes in ${Math.ceil(left)}d`);
    if (group.meta.unnamed && !group.open)
        tags.push('not named');
    if (!group.open && !group.importFolder && !group.meta.unnamed && group.lastUsed && Date.now() - group.lastUsed > STALE_MS)
        tags.push('unused 3+ months');
    if (group.meta.woke) classes.push('woke');

    if (state.selectedGroups.has(group.key)) classes.push('picked');
    const items = (mainSection(group) ?? group.sections[0])?.items ?? [];
    const $stack = h('span', { class: 'gstack', 'aria-hidden': 'true' }, ...items.slice(0, 3).map(favicon));
    const $pick = title ? null : h('input', { type: 'checkbox', class: 'gpick', checked: state.selectedGroups.has(group.key), 'aria-label': `Select ${displayName(group)}`, tabindex: '-1' });
    const $head = h('div', { class: classes.join(' '), draggable: title ? null : 'true', dataset: { group: group.key }, title: nav ? displayName(group) : null, tabindex: title ? null : '0', role: title ? null : 'button', 'aria-label': title ? null : displayName(group), 'aria-expanded': nav || title ? null : String(!!expanded) },
        h('span', { class: 'caret', text: '▸' }),
        $pick,
        h('span', { class: `dot ${dotClass(group)}`, title: dotTitle(group) }),
        h('span', { class: 'gtile', 'aria-hidden': 'true', text: initialOf(group) }),
        h('span', { class: `gname${group.name && !group.meta.unnamed ? '' : ' unnamed'}`, title: group.open ? (group.open.id === state.currentWindowId ? 'The window you are in. Rename it from ⋯ or with F2' : `${IS_PANEL ? 'Click' : 'Double-click'} to switch to this window. Rename it from ⋯ or with F2`) : canRename(group) ? (group.meta.unnamed ? `Kept because it was closed. ${IS_PANEL ? 'Click' : 'Double-click'} to reopen it; name it from ⋯ or with F2` : `${IS_PANEL ? 'Click' : 'Double-click'} to reopen it. Rename it from ⋯ or with F2`) : group.importFolder ? 'Not made by Live Sessions: click Set up to name it and keep it saved' : null }, ...highlight(displayName(group))),
        group.meta.woke ? h('span', { class: 'tag back', text: 'back', title: 'Its snooze is over' }) : null,
        group.meta.note ? h('span', { class: 'gnote', text: group.meta.note, title: group.meta.note }) : null,
        ...tags.map(tag => h('span', { class: 'tag', text: tag, title: /^goes /.test(tag) ? 'Not used for a while: it moves to the Recycle bin soon. Open it, or stash it to keep it.' : null })),
        $stack,
        h('span', { class: 'gcount', text: String(tabCount(group)) }),
        actions,
        title ? null : h('span', { class: 'gmeta', text: shortSummary(group) }),
    );
    $head.style.setProperty('--wc', windowColor(group));
    return $head;
}

/** Colours a window can get in the Window colours look. */
const WINDOW_COLORS = ['#e5484d', '#f76b15', '#e2a336', '#30a46c', '#12a594', '#0090ff', '#3e63dd', '#8e4ec6', '#d6409f', '#8d8d86'];

/**
 * A window's colour: the one picked for it, or one chosen from its name so it stays the same.
 * @param {Group} group
 * @returns {string}
 */
function windowColor(group) {
    const picked = state.windowColors[orderKey(group)];
    if (picked)
        return picked;
    const seed = group.name || group.lsid || group.key;
    return WINDOW_COLORS[[...seed].reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) % 9973, 3) % (WINDOW_COLORS.length - 1)];
}

/** @param {Group} group @returns {string} The letter on a window's tile */
const initialOf = group => ([...displayName(group).replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? '•').toUpperCase();

/**
 * Window colours look: a row of tiles for the open windows, to switch with one click.
 */
function renderStrip() {
    let $strip = $('wstrip');
    if (!$strip) {
        $strip = h('div', { id: 'wstrip', role: 'toolbar', 'aria-label': 'Open windows' });
        $('top').append($strip);
    }
    $strip.replaceChildren();
    for (const group of sortedGroups('open')) {
        const isCurrent = group.open.id === state.currentWindowId;
        const $tile = h('button', { type: 'button', class: `stile${isCurrent ? ' current' : ''}${isMinimized(group) ? ' minimized' : ''}`, dataset: { group: group.key, tip: isCurrent ? `${displayName(group)} (you are here)` : `Switch to ${displayName(group)}` }, 'aria-label': displayName(group), text: initialOf(group) });
        $tile.style.setProperty('--wc', windowColor(group));
        $tile.addEventListener('click', () => !isCurrent && activateGroup(group));
        $strip.append($tile);
    }
    const $add = h('button', { type: 'button', class: 'stile add', dataset: { tip: 'Open a new window' }, 'aria-label': 'Open a new window', text: '+' });
    $add.addEventListener('click', () => newWindow());
    $strip.append($add);
}

/**
 * Pick a window's colour (Window colours look). Kept on this computer.
 * @param {Group} group
 */
function colorDialog(group) {
    const $overlay = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Window colour' });
    const close = () => { $overlay.remove(); removeEventListener('keydown', onKey, true); };
    const onKey = event => { if (event.key === 'Escape') { close(); event.stopImmediatePropagation(); } };
    const save = async color => {
        close();
        const colors = { ...state.windowColors };
        if (color) colors[orderKey(group)] = color;
        else delete colors[orderKey(group)];
        await browser.storage.local.set({ window_colors: colors });
    };
    const current = state.windowColors[orderKey(group)];
    const $swatches = h('div', { class: 'swatches' });
    for (const color of WINDOW_COLORS) {
        const $s = h('button', { type: 'button', class: `swatch${color === current ? ' on' : ''}`, 'aria-label': color, title: color });
        $s.style.setProperty('--wc', color);
        $s.addEventListener('click', () => save(color));
        $swatches.append($s);
    }
    const $auto = h('button', { type: 'button', text: current ? 'Automatic' : '✓ Automatic' });
    $auto.addEventListener('click', () => save(null));
    const $cancel = h('button', { type: 'button', text: 'Cancel' });
    $cancel.addEventListener('click', close);
    $overlay.addEventListener('click', event => event.target === $overlay && close());
    $overlay.append(h('div', { class: 'box' }, h('h3', { text: `Colour for "${displayName(group)}"` }), h('p', { class: 'muted', text: 'Used by the Window colours look. Automatic picks one from the name.' }), $swatches, h('div', { class: 'buttons' }, $auto, $cancel)));
    document.body.append($overlay);
    addEventListener('keydown', onKey, true);
    /** @type {HTMLElement?} */ ($swatches.querySelector('.on') ?? $swatches.firstElementChild)?.focus();
}

/** Line icons (16×16, drawn with the text colour) for the window buttons. */
const ICONS = {
    go: ['M9 2.5h4.5V7', 'M13.5 2.5 8 8', 'M11.5 9.5v4h-9v-9h4'],
    open: ['M2.5 3.5h11v10h-11z', 'M2.5 6h11', 'M8 12V8.5', 'M6.2 10.2 8 8.4l1.8 1.8'],
    move: ['M1.5 5.5h5v6h-5z', 'M8.5 8.5h6', 'M12.5 6.5l2 2-2 2'],
    moveGo: ['M1.5 5.5h4v6h-4z', 'M7 8.5h3.5', 'M8.8 6.5l2 2-2 2', 'M12.3 6.5l2 2-2 2'],
    sound: ['M2.5 6h2.5l3.5-3v10l-3.5-3h-2.5z', 'M11 5.5a3.5 3.5 0 0 1 0 5', 'M12.8 3.6a6.2 6.2 0 0 1 0 8.8'],
    muted: ['M2.5 6h2.5l3.5-3v10l-3.5-3h-2.5z', 'M11 6l3.5 3.5', 'M14.5 6 11 9.5'],
};

/**
 * A small icon button; its tooltip (shown when you hover it) says what it does.
 * @param {string} action
 * @param {keyof typeof ICONS} icon
 * @param {string} label
 * @param {string} [cls]
 * @returns {HTMLButtonElement}
 */
function iconButton(action, icon, label, cls = '') {
    const NS = 'http://www.w3.org/2000/svg';
    const $svg = document.createElementNS(NS, 'svg');
    // Size and colours set on the icon itself, so it draws even if a style doesn't apply
    for (const [name, value] of Object.entries({ viewBox: '0 0 16 16', width: '15', height: '15', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }))
        $svg.setAttribute(name, value);
    for (const d of ICONS[icon]) {
        const $path = document.createElementNS(NS, 'path');
        $path.setAttribute('d', d);
        $svg.append($path);
    }
    const $b = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: `iconBtn ${cls}`.trim(), dataset: { action, tip: label }, 'aria-label': label }));
    $b.append($svg);
    return $b;
}

/**
 * Coloured state dot, as in the toolbar panel.
 * @param {Group} group
 * @returns {string}
 */
function dotClass(group) {
    if (group.open) return group.open.incognito ? 'private' : group.open.state === 'minimized' ? (group.name ? 'minimized' : 'minimized unnamed') : group.name ? 'saved' : 'unsaved';
    if (group.importFolder) return 'imported';
    if (group.loose) return 'loose';
    if (group.stashed) return group.meta.woke ? 'stashed woke' : 'stashed';
    return group.ownFolder ? 'closed' : 'remote';
}
/** @param {Group} group @returns {string} */
const dotTitle = group => ({ private: 'Open, private (not saved)', saved: 'Open and saved', unsaved: 'Open, not named', minimized: 'Minimized', imported: 'Needs setup', loose: 'Closed, not named', stashed: 'Stashed', closed: 'Closed, saved', remote: 'On another computer' })[dotClass(group).split(' ')[0]];

/**
 * Days left before a closed (not stashed) window goes to the Recycle bin, or null if it doesn't expire.
 * @param {Group} group
 * @returns {number?}
 */
function expiresIn(group) {
    if (group.loose)
        return state.expireDays > 0 ? state.expireDays - (Date.now() - group.loose.time) / 86400000 : null;
    const days = group.stashed ? (group.meta.until > Date.now() ? 0 : state.stashDays) : state.expireDays;
    if (group.open || !group.ownFolder || !group.lsid || !(days > 0))
        return null;
    const closedAt = state.closedTimes[group.lsid];
    return closedAt ? days - (Date.now() - closedAt) / 86400000 : days;
}

/**
 * Everything that can be done to a window, for its ⋯ menu (and right-click).
 * @param {Group} group
 * @returns {{ label: string, run: () => any, danger?: boolean }[]}
 */
function groupMenuItems(group) {
    const items = [];
    const selected = selectedItems();
    const section = mainSection(group);
    if (group.open) {
        if (group.open.id !== state.currentWindowId)
            items.push({ label: 'Switch to window', run: () => browser.windows.update(group.open.id, { focused: true }) });
        items.push({ label: group.name ? 'Rename…' : 'Name window…', run: () => startRenameByKey(group.key) });
        if (!group.open.incognito) {
            items.push({ label: 'Stash window', run: () => stashWindow(group) });
            items.push({ label: 'Stash with snooze or note…', run: () => stashDialog(group) });
        }
        if (selected.length && section)
            items.push({ label: `Move ${selected.length} selected tab(s) here`, run: () => bringSelected(group) });
        if (group.open.id !== state.currentWindowId && group.open.incognito === currentIsPrivate())
            items.push({ label: 'Move this tab here', run: () => moveCurrentTab(group, false) });
        items.push({ label: 'Duplicate window…', run: () => openCopy(group) });
        items.push({ label: 'New tab in window', run: () => browser.tabs.create({ windowId: group.open.id }) });
        items.push(...mergeItems(group, { windowId: group.open.id }));
        items.push({ label: 'Close duplicate tabs', run: () => removeDuplicates(group, { windowId: group.open.id }) });
        items.push({ label: 'Merge windows into this one…', run: () => mergeInto(group) });
        if (group.lsid)
            items.push({ label: 'Version history…', run: () => showVersions(group) });
        if (group.ownFolder && group.name)
            items.push(keepStashedItem(group));
        items.push(...colorItem(group));
        items.push(...sameComputerItems(group));
        items.push({ label: 'Close window', run: () => closeWindow(group), danger: true });
        return items;
    }
    if (group.importFolder) {
        items.push({ label: 'Set up…', run: () => setUp(group) });
        items.push({ label: 'Open as unsaved window', run: () => openCopy(group, { ask: false }) });
        if (selected.length && section)
            items.push({ label: `Move ${selected.length} selected tab(s) here`, run: () => bringSelected(group) });
        items.push({ label: 'Delete folder…', run: () => deleteSaved(group), danger: true });
        return items;
    }
    if (group.loose) {
        items.push({ label: 'Open window', run: () => reopen(group) });
        items.push({ label: 'Name and keep…', run: () => startRenameByKey(group.key) });
        items.push({ label: 'Stash with snooze or note…', run: () => stashDialog(group) });
        items.push({ label: 'Move to Recycle bin', run: () => runBg({ type: 'looseDelete', id: group.loose.id }, `"${displayName(group)}" is in the Recycle bin`), danger: true });
        return items;
    }
    if (group.ownFolder || group.others.length)
        items.push({ label: group.stashed ? 'Unstash (open window)' : 'Open window', run: () => reopen(group) });
    if (group.others.length && (group.ownFolder || group.others.length > 1))
        items.push({ label: 'Open with tabs from every device', run: () => reopen(group, true) });
    if (group.ownFolder || group.others.length) {
        items.push({ label: 'Open as unsaved window', run: () => openCopy(group, { ask: false }) });
        items.push({ label: 'Open as a copy…', run: () => openCopy(group) });
    }
    if (canRename(group))
        items.push({ label: group.meta.unnamed ? 'Name and keep…' : 'Rename…', run: () => startRenameByKey(group.key) });
    if (selected.length && section)
        items.push({ label: `Move ${selected.length} selected tab(s) here`, run: () => bringSelected(group) });
    if (group.ownFolder && !currentIsPrivate())
        items.push({ label: 'Save this tab here', run: () => moveCurrentTab(group, false) });
    if (group.ownFolder) {
        items.push(...mergeItems(group, { folderId: group.ownFolder.id }));
        items.push({ label: 'Remove duplicate tabs', run: () => removeDuplicates(group, { folderId: group.ownFolder.id }) });
        items.push({ label: 'Merge windows into this one…', run: () => mergeInto(group) });
        if (group.lsid)
            items.push({ label: 'Version history…', run: () => showVersions(group) });
        if (group.stashed) {
            items.push({ label: group.meta.until || group.meta.note ? 'Change snooze or note…' : 'Snooze or add a note…', run: () => stashDialog(group) });
            if (group.meta.until)
                items.push({ label: 'Cancel snooze', run: () => setStashInfo(group, { until: 0 }) });
            if (group.meta.woke)
                items.push({ label: 'Clear “back” mark', run: () => setStashInfo(group, { until: 0, clearWoke: true }) });
            items.push({ label: 'Move to Closed windows', run: () => setStashed(group, false) });
        } else {
            if (!group.meta.unnamed)
                items.push(keepStashedItem(group));
            items.push({ label: 'Move to Stashed', run: () => setStashed(group, true) });
            items.push({ label: 'Stash with snooze or note…', run: () => stashDialog(group) });
        }
    }
    items.push(...colorItem(group));
    items.push(...sameComputerItems(group));
    if (group.ownFolder)
        items.push({ label: 'Delete saved window…', run: () => deleteSaved(group), danger: true });
    return items;
}

/** @param {Group} group */
const colorItem = group => document.body.classList.contains('look-colours') ? [{ label: 'Window colour…', run: () => colorDialog(group) }] : [];

/**
 * "This is this computer" for each other computer this window is saved on: for a folder left behind by a reinstall.
 * @param {Group} group
 */
function sameComputerItems(group) {
    return group.others.map(({ device, folder }) => ({
        label: `“${device}” is this computer…`,
        run: async () => {
            if (!await confirmDialog(`Treat "${device}" as this computer? Its windows become this computer's again. Where both have the same window, the older copy goes to the Recycle bin, where you can restore it.`, 'Merge'))
                return;
            runBg({ type: 'mirrorMergeDevice', folderId: folder.parentId }, result => `This computer is "${result?.name ?? device}": ${result?.moved ?? 0} window(s) moved, ${result?.binned ?? 0} older copies in the Recycle bin`);
        },
    }));
}

/**
 * Toolbar panel: a strip for the window you're in (name it, stash it, tidy it), above the full list.
 */
function renderHere() {
    const group = groupsByKey.get(`w:${state.currentWindowId}`);
    const $here = $('here');
    if (!group) {
        $here.hidden = true;
        return;
    }
    $here.hidden = false;
    let $name = /** @type {HTMLInputElement?} */ ($here.querySelector('.hereName'));
    if (!$name) {
        $name = h('input', { type: 'text', class: 'hereName', autocomplete: 'off', spellcheck: 'false', placeholder: 'Name this window to keep it saved', 'aria-label': 'Name of this window' });
        const save = async () => {
            const g = groupsByKey.get(`w:${state.currentWindowId}`);
            if (g && Name.validify($name.value) !== g.name) {
                await commitRename(g, $name.value);
                scheduleRefresh();
            }
        };
        $name.addEventListener('keydown', event => {
            if (event.key === 'Enter') { save(); $search.focus(); }
            else if (event.key === 'Escape' && $name.value !== groupsByKey.get(`w:${state.currentWindowId}`)?.name) {
                $name.value = groupsByKey.get(`w:${state.currentWindowId}`)?.name ?? '';
                event.preventDefault();
                event.stopPropagation();
            }
        });
        $name.addEventListener('change', save);
        const button = (label, title, run) => {
            const $b = h('button', { type: 'button', title, text: label });
            $b.addEventListener('click', () => run(groupsByKey.get(`w:${state.currentWindowId}`)));
            return $b;
        };
        $here.replaceChildren(
            h('div', { class: 'hereTop' }, h('span', { class: 'dot' }), $name),
            h('div', { class: 'hereStatus' }),
            h('div', { class: 'hereActions' },
                button('Stash', 'Close this window and keep it under Stashed windows', g => stashWindow(g)),
                button('Snooze…', 'Stash with a note, or until a time when it comes back by itself', g => stashDialog(g)),
                button('Duplicate', 'Open the same tabs in a new, unsaved window', g => openCopy(g, { ask: false })),
                button('Close duplicates', 'Close tabs that are open twice in this window', g => removeDuplicates(g, { windowId: g.open.id })),
            ),
        );
    }
    if (document.activeElement !== $name)
        $name.value = group.name;
    $here.querySelector('.dot').className = `dot ${dotClass(group)}`;
    const tabs = `${tabCount(group)} tab${tabCount(group) === 1 ? '' : 's'}`;
    const days = state.expireDays;
    $here.querySelector('.hereStatus').textContent = group.open.incognito ? `Private, not saved. ${tabs}.`
        : group.name ? `Saved. ${tabs}, kept up to date as you go.${group.meta.keep ? ' Goes back to Stashed when closed.' : ''}`
            : `Not named. ${tabs}. ${days > 0 ? `Kept ${days} days after closing.` : 'Kept after closing.'}`;
    for (const $b of $here.querySelectorAll('.hereActions button:nth-child(-n+2)'))
        /** @type {HTMLButtonElement} */ ($b).disabled = group.open.incognito;
    $here.classList.toggle('private', group.open.incognito);
}

/**
 * Menu item that turns "goes back to Stashed when closed" on or off.
 * @param {Group} group
 */
const keepStashedItem = group => ({
    label: group.meta.keep ? '✓ Back to Stashed when closed' : 'Back to Stashed when closed',
    run: () => runBg({ type: 'mirrorSetKeepStashed', folderId: group.ownFolder.id, keep: !group.meta.keep },
        group.meta.keep ? `"${displayName(group)}" now goes to Closed windows when closed` : `"${displayName(group)}" now goes back to Stashed when closed`),
});

/**
 * @param {Group} group
 * @param {Set<string> | true} filter
 * @returns {HTMLElement}
 */
function groupBody(group, filter) {
    const body = h('div', { class: 'gbody', dataset: { group: group.key } });
    body.style.setProperty('--wc', windowColor(group));
    const main = mainSection(group);
    const mainUrls = new Set((main?.items ?? []).map(item => item.url));
    group.sections.forEach((section, i) => {
        let items = filter === true ? section.items : section.items.filter(item => filter.has(item.key));
        if (main && !section.target) {
            // Another computer's copy of this window: only the tabs this one doesn't have, folded away until clicked
            items = items.filter(item => !mainUrls.has(item.url));
            if (!items.length)
                return;
            const key = `${group.key}:${section.label}`;
            const open = filter !== true || state.openOthers.has(key);
            const $toggle = h('button', { type: 'button', class: `shead toggle${open ? ' open' : ''}`, 'aria-expanded': String(open),
                text: `${section.label}: ${items.length} tab${items.length === 1 ? '' : 's'} not in this window` });
            $toggle.addEventListener('click', () => {
                state.openOthers.has(key) ? state.openOthers.delete(key) : state.openOthers.add(key);
                render();
            });
            body.append($toggle);
            if (!open)
                return;
        } else if (filter !== true && !items.length) {
            return;
        } else if (section.label) {
            body.append(h('div', { class: 'shead', text: `${section.label}: ${section.items.length} tab${section.items.length === 1 ? '' : 's'}${section.target ? '' : ', read-only'}` }));
        }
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
    const classes = ['row', item.kind === 'tab' ? 'live' : 'saved'];
    if (item.active) classes.push('active');
    if (item.discarded) classes.push('discarded');
    if (state.selected.has(item.key)) classes.push('selected');
    const readOnly = !item.section.target;
    const container = containerOf(item);
    const $ctx = container ? h('span', { class: 'ctx', title: `Container: ${container.name}` }) : null;
    $ctx?.style.setProperty('--ctx', container.colorCode || 'var(--soft-text)');
    return h('div', { class: classes.join(' '), draggable: 'true', tabindex: '-1', dataset: { key: item.key }, title: `${item.title}\n${item.url}${container ? `\nContainer: ${container.name}` : ''}` },
        $ctx,
        favicon(item),
        item.pinned ? h('span', { class: 'pin', title: 'Pinned', text: '📌' }) : null,
        h('span', { class: 'title' }, ...highlight(item.title)),
        h('span', { class: 'host' }, ...highlight(hostOf(item.url))),
        item.kind === 'tab' && (item.audible || item.muted)
            ? iconButton('mute', item.muted ? 'muted' : 'sound', item.muted ? 'Unmute this tab' : 'Mute this tab', `audio${item.muted ? ' muted' : ''}`)
            : null,
        readOnly ? null : h('button', { type: 'button', class: 'x', dataset: { action: 'close' }, title: item.kind === 'tab' ? 'Close tab (or middle-click it)' : 'Remove saved tab', text: '×' }),
    );
}

/**
 * The tab's container (open tabs by id, saved tabs by the name kept with them), if it has one.
 * @param {Item} item
 * @returns {{ name: string, colorCode: string }?}
 */
function containerOf(item) {
    if (item.cookieStoreId)
        return state.containers.get(item.cookieStoreId) ?? null;
    if (item.container)
        return state.containers.get(`name:${item.container}`) ?? { name: item.container, colorCode: '' };
    return null;
}

/**
 * Text with the search words marked.
 * @param {string} text
 * @returns {(string | HTMLElement)[]}
 */
function highlight(text) {
    const query = state.query.toLowerCase();
    const lower = text.toLowerCase();
    if (!query || lower.length !== text.length)
        return [text];
    const parts = [];
    let from = 0;
    for (let at = lower.indexOf(query); at !== -1; at = lower.indexOf(query, from)) {
        parts.push(text.slice(from, at), h('mark', { text: text.slice(at, at + query.length) }));
        from = at + query.length;
    }
    parts.push(text.slice(from));
    return parts.filter(part => part !== '');
}

/**
 * @param {Item} item
 * @returns {HTMLElement}
 */
function favicon(item) {
    const src = item.favIconUrl;
    if (src && (src.startsWith('https:') || src.startsWith('http:') || src.startsWith('data:image')))
        return h('img', { class: 'fav', src, alt: '' });
    const site = hostOf(item.url).replace(/^www\./, '');
    const $badge = h('span', { class: 'fav', text: (site[0] || '•').toUpperCase(), 'aria-hidden': 'true' });
    if (site) // Each site gets its own colour, so saved tabs (which have no icons) are easier to tell apart
        $badge.style.setProperty('--hue', String([...site].reduce((hash, c) => (hash * 31 + c.charCodeAt(0)) % 360, 7)));
    return $badge;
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
    $('selectionBar').hidden = !state.selected.size;
    $('selectionCount').textContent = `${state.selected.size} tab${state.selected.size === 1 ? '' : 's'} selected`;
    for (const $head of document.querySelectorAll('.ghead[data-group]')) {
        const picked = state.selectedGroups.has($head.dataset.group);
        $head.classList.toggle('picked', picked);
        $head.classList.toggle('chosen', !IS_PANEL && $head.dataset.group === state.chosenKey);
        const $box = /** @type {HTMLInputElement?} */ ($head.querySelector('.gpick'));
        if ($box) $box.checked = picked;
    }
    document.body.classList.toggle('picking', state.selectedGroups.size > 0);
    renderWindowBar();
}

/** @returns {Group[]} */
const selectedGroups = () => [...state.selectedGroups].map(key => groupsByKey.get(key)).filter(Boolean);

/**
 * The bar for acting on several selected windows at once. Only actions that fit at least one of them are offered.
 */
function renderWindowBar() {
    const groups = selectedGroups();
    const $bar = $('windowBar');
    $bar.hidden = !groups.length;
    if (!groups.length)
        return;
    const count = (list, word = 'window') => `${list.length} ${word}${list.length === 1 ? '' : 's'}`;
    const canOpen = groups.filter(g => !g.open && !g.importFolder);
    const canStash = groups.filter(g => (g.open && !g.open.incognito) || (!g.open && g.ownFolder && !g.stashed) || g.loose);
    const canUnstash = groups.filter(g => !g.open && g.ownFolder && g.stashed);
    const canClose = groups.filter(g => g.open);
    const canDelete = groups.filter(g => !g.open && (g.ownFolder || g.importFolder || g.loose));
    const canMerge = groups.length > 1 && groups.some(g => g.open || g.ownFolder);
    const buttons = [
        canOpen.length && ['Open', `Open ${count(canOpen)}`, () => bulkOpen(canOpen)],
        canStash.length && ['Stash', `Stash ${count(canStash)}`, () => bulkStash(canStash)],
        canUnstash.length && ['Move to Closed', `Move ${count(canUnstash)} to Closed windows`, () => bulkUnstash(canUnstash)],
        canMerge && ['Merge…', 'Merge the selected windows into one', () => bulkMerge(groups)],
        canClose.length && ['Close', `Close ${count(canClose, 'open window')}`, () => bulkClose(canClose)],
        canDelete.length && ['Delete', `Move ${count(canDelete)} to the Recycle bin`, () => bulkDelete(canDelete), 'danger'],
    ].filter(Boolean);
    $bar.replaceChildren(h('span', { class: 'barCount', text: `${count(groups)} selected` }));
    for (const [label, title, run, cls] of buttons) {
        const $b = h('button', { type: 'button', title, text: label, class: cls });
        $b.addEventListener('click', run);
        $bar.append($b);
    }
    const $clear = h('button', { type: 'button', class: 'icon', title: 'Clear selection (Esc)', 'aria-label': 'Clear selection', text: '✕' });
    $clear.addEventListener('click', clearGroupSelection);
    $bar.append($clear);
}

function clearGroupSelection() {
    state.selectedGroups.clear();
    updateSelectionUI();
}

/**
 * Run an action on each window, then report.
 * @param {Group[]} groups
 * @param {(group: Group) => Promise<any>} action
 * @param {(done: number) => string} message
 */
async function bulk(groups, action, message) {
    clearGroupSelection();
    let done = 0;
    const failed = [];
    for (const group of groups) {
        try {
            await action(group);
            done++;
        } catch (e) {
            failed.push(`${displayName(group)}: ${e.message}`);
        }
    }
    showStatus(failed.length ? `${message(done)} Not done: ${failed.join('; ')}` : message(done));
    scheduleRefresh();
}

const bulkOpen = groups => bulk(groups, group => group.loose
    ? browser.runtime.sendMessage({ type: 'looseOpen', id: group.loose.id })
    : browser.runtime.sendMessage({ type: 'mirrorReopen', folderIds: [(group.ownFolder ?? group.others[0].folder).id] }),
    n => `Opened ${n} window(s).`).then(doneInPanel);

async function bulkStash(groups) {
    const unnamed = groups.filter(g => g.open ? !g.name : g.loose);
    if (unnamed.length) {
        showStatus(`Name ${unnamed.map(displayName).join(', ')} first to stash ${unnamed.length === 1 ? 'it' : 'them'}.`);
        groups = groups.filter(g => !unnamed.includes(g));
        if (!groups.length)
            return;
    }
    await bulk(groups, group => group.open
        ? browser.runtime.sendMessage({ type: 'mirrorStash', windowId: group.open.id })
        : browser.runtime.sendMessage({ type: 'mirrorSetStashed', folderId: group.ownFolder.id, stashed: true }),
        n => `Stashed ${n} window(s).`);
}

const bulkUnstash = groups => bulk(groups, group => browser.runtime.sendMessage({ type: 'mirrorSetStashed', folderId: group.ownFolder.id, stashed: false }),
    n => `Moved ${n} window(s) to Closed windows.`);

async function bulkClose(groups) {
    const unsaved = groups.filter(g => g.open.incognito);
    if (unsaved.length && !await confirmDialog(`${unsaved.length} of these are private windows, which aren't saved. Close them anyway?`, 'Close windows'))
        return;
    await bulk(groups, group => browser.windows.remove(group.open.id), n => `Closed ${n} window(s).`);
}

async function bulkDelete(groups) {
    const keep = state.binDays > 0 ? `for ${state.binDays} days` : 'until you empty it';
    if (!await confirmDialog(`Move ${groups.length} window(s) to the Recycle bin? You can restore them from there ${keep}.`, 'Move to Recycle bin'))
        return;
    await bulk(groups, group => group.loose
        ? browser.runtime.sendMessage({ type: 'looseDelete', id: group.loose.id })
        : browser.runtime.sendMessage({ type: 'mirrorDelete', folderId: (group.ownFolder ?? group.importFolder).id }),
        n => `Moved ${n} window(s) to the Recycle bin.`);
}

/**
 * Merge the selected windows: pick which one the others go into.
 * @param {Group[]} groups
 */
function bulkMerge(groups) {
    const targets = groups.filter(g => g.open || (g.ownFolder && !g.loose));
    listDialog('Merge windows', 'Pick the window the others go into. Tabs it already has are skipped; the others close and go to the Recycle bin (copies from other computers are only copied from).',
        targets.map(target => ({
            text: displayName(target),
            detail: `${target.open ? 'open' : target.stashed ? 'stashed' : 'closed'}, ${tabCount(target)} tab(s)`,
            actions: [{ label: 'Merge into this', run: async () => {
                const sources = groups.filter(g => g !== target && !g.loose).map(windowRef);
                clearGroupSelection();
                await runBg({ type: 'mirrorMergeWindows', sources, target: windowRef(target) }, result => `Merged ${result?.merged ?? sources.length} window(s) into "${displayName(target)}"`);
            } }],
        })));
}

/**
 * Move this window's selected tab(s) to another window, or save them into a closed one.
 * @param {Group} group
 * @param {boolean} go - Also switch to that window
 */
async function moveCurrentTab(group, go) {
    if (group.open) {
        await browser.runtime.sendMessage({ type: 'action', action: go ? 'bring' : 'send', windowId: group.open.id });
    } else if (group.ownFolder) {
        const tabs = await browser.tabs.query({ windowId: state.currentWindowId, highlighted: true });
        const saved = await browser.runtime.sendMessage({ type: 'panelSaveToFolder', folderId: group.ownFolder.id, tabIds: tabs.map(tab => tab.id) })
            .then(n => { showStatus(`Saved ${n ?? tabs.length} tab(s) into "${displayName(group)}"`); return true; }, e => { showStatus(e.message); return false; });
        if (saved && go)
            await browser.runtime.sendMessage({ type: 'mirrorReopen', folderIds: [group.ownFolder.id] });
        scheduleRefresh();
    }
    if (go || group.open) doneInPanel();
}

/** @returns {boolean} Whether the window this page belongs to is private */
const currentIsPrivate = () => !!groupsByKey.get(`w:${state.currentWindowId}`)?.open?.incognito;


// ─── Refreshing ─────────────────────────────────────────────────────────────

let refreshTimer = 0;

function scheduleRefresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 150);
}

let loading = false;

async function refresh() {
    if (state.dragging || state.editing) {
        state.refreshPending = true;
        return;
    }
    state.refreshPending = false;
    const scrollTop = $pane.scrollTop;
    loading = true;
    try {
        await load();
    } finally {
        setTimeout(() => loading = false, 50); // Storage writes made while loading (tidying old entries) don't start another refresh
    }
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
browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local')
        return;
    if (changes.section_order) {
        state.sectionOrder = cleanSectionOrder(changes.section_order.newValue);
        render();
    }
    if (changes.window_colors) {
        state.windowColors = changes.window_colors.newValue ?? {};
        render();
    }
    if (changes.look)
        setTimeout(render); // theme.js swaps the look's class first
    // Closed unnamed windows, the Recycle bin, closing times and keep-times all live here: stay current with them
    if (!loading && Object.keys(changes).some(key => key.startsWith('ls:') || key.endsWith('_days')))
        scheduleRefresh();
});
// Another view or the right-click menu changed something
browser.runtime.onMessage.addListener(message => {
    if (message?.type === 'lsChanged')
        scheduleRefresh();
});
// Coming back to a view that was hidden: catch up
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && scheduleRefresh());


// ─── Actions ────────────────────────────────────────────────────────────────

/**
 * A kept tab as bookmark data, with its annotations (container, pinned...) so they come back when it opens.
 * @param {Item} item
 */
const linkData = item => ({ title: item.rawTitle ?? item.title, url: item.url });

/**
 * Go to an item: switch to an open tab, or open a saved tab in the window this page is in.
 * @param {Item} item
 */
async function goTo(item) {
    if (item.kind === 'tab') {
        const { windowId } = item.section.target;
        await browser.tabs.update(item.id, { active: true });
        await browser.windows.update(windowId, { focused: true });
        doneInPanel();
        return;
    }
    if (item.kind === 'link') {
        await browser.runtime.sendMessage({ type: 'mirrorOpenLinks', links: [linkData(item)], windowId: state.currentWindowId, activate: true })
            .catch(e => showStatus(`Could not open: ${e.message}`));
        return;
    }
    await browser.runtime.sendMessage({ type: 'mirrorOpenBookmarks', bookmarkIds: [item.id], windowId: state.currentWindowId, activate: true });
}

/**
 * Close tabs / remove saved tabs. Other devices' saved tabs are skipped.
 * @param {Item[]} items
 */
async function closeItems(items) {
    const tabs = items.filter(item => item.kind === 'tab');
    const bookmarks = items.filter(item => item.kind === 'bm' && item.section.target);
    const skipped = items.filter(item => item.kind === 'bm' && !item.section.target).length;
    // What's needed to put them back (Undo)
    const saved = bookmarks.map(item => ({ parentId: item.section.target.folderId, index: item.index, title: item.rawTitle ?? item.title, url: item.url }));
    let closed = 0;
    if (tabs.length) {
        await browser.tabs.remove(tabs.map(item => item.id))
            .then(() => closed = tabs.length)
            .catch(e => showStatus(`Could not close tabs: ${e.message}`));
    }
    let removed = 0;
    for (const { id } of bookmarks)
        await browser.bookmarks.remove(id).then(() => removed++, () => {});
    for (const item of items)
        state.selected.delete(item.key);
    updateSelectionUI();
    if (skipped) {
        showStatus(`${skipped} tab(s) saved on another device were left alone. Remove them on that device.`);
    } else if (closed || removed) {
        const what = closed + removed === 1 ? `"${items.find(item => item.kind !== 'link')?.title ?? 'tab'}"` : `${closed + removed} tabs`;
        showStatus(`${closed ? 'Closed' : 'Removed'} ${what}`, { label: 'Undo', run: () => undoClose(closed ? tabs : [], saved.slice(0, removed)) });
    }
}

/**
 * Put back tabs that were just closed (from Firefox's recently closed list) and saved tabs that were just removed.
 * @param {Item[]} tabs
 * @param {{ parentId: BNodeId, index: number, title: string, url: string }[]} saved
 */
async function undoClose(tabs, saved) {
    let back = 0;
    if (tabs.length) {
        const recent = await browser.sessions.getRecentlyClosed({ maxResults: 25 });
        const used = new Set();
        for (const item of [...tabs].reverse()) {
            const url = item.rawUrl ?? item.url;
            const entry = recent.find(e => e.tab && !used.has(e.tab.sessionId) && e.tab.url === url)
                ?? recent.find(e => e.window && !used.has(e.window.sessionId) && e.window.tabs?.some(t => t.url === url));
            const sessionId = entry?.tab?.sessionId ?? entry?.window?.sessionId;
            if (!sessionId)
                continue;
            used.add(sessionId);
            await browser.sessions.restore(sessionId).then(() => back += entry.tab ? 1 : entry.window.tabs.length, () => {});
        }
    }
    for (const bookmark of [...saved].sort((a, b) => a.index - b.index))
        await browser.bookmarks.create(bookmark).then(() => back++, () => {});
    showStatus(back ? `Put back ${back} tab${back === 1 ? '' : 's'}` : 'Could not put them back: Firefox no longer has them');
    scheduleRefresh();
}

/**
 * @param {Group} group
 * @param {boolean} [allDevices]
 */
async function reopen(group, allDevices = false) {
    if (group.loose) {
        await runBg({ type: 'looseOpen', id: group.loose.id });
        return;
    }
    const folderIds = allDevices
        ? [group.ownFolder, ...group.others.map(o => o.folder)].filter(Boolean).map(f => f.id)
        : [(group.ownFolder ?? group.others[0].folder).id];
    showStatus(`Opening "${displayName(group)}"...`);
    await browser.runtime.sendMessage({ type: 'mirrorReopen', folderIds });
    hideStatus();
}

/**
 * Open a copy of a window in a new window, leaving the original as it is. Without a name the copy isn't saved.
 * @param {Group} group
 * @param {{ ask?: boolean }} [options] - ask: prompt for an optional name
 */
async function openCopy(group, { ask = true } = {}) {
    let name = '';
    if (ask) {
        const text = group.open
            ? `Duplicate "${displayName(group)}" into a new window. Name the copy to keep it saved, or leave it blank for a window that isn't saved.`
            : `Open a copy of "${displayName(group)}" in a new window. The saved window stays as it is. Name the copy to keep it saved too, or leave it blank for a window that isn't saved.`;
        const answer = await promptDialog(text, group.open ? 'Duplicate' : 'Open copy', { placeholder: 'Leave blank: not saved' });
        if (answer === null)
            return;
        name = Name.validify(answer);
    }
    const source = group.open
        ? { windowId: group.open.id }
        : { folderIds: [(group.ownFolder ?? group.importFolder ?? group.others[0].folder).id] };
    showStatus(`Opening a copy of "${displayName(group)}"…`);
    await browser.runtime.sendMessage({ type: 'mirrorOpenCopy', ...source, name })
        .then(hideStatus, e => showStatus(`Could not open a copy: ${e.message}`));
}

/**
 * @param {Group} group
 */
async function deleteSaved(group) {
    const folder = group.ownFolder ?? group.importFolder;
    const count = mainSection(group)?.items.length ?? 0;
    const what = group.importFolder ? `the folder "${displayName(group)}"` : `the saved window "${displayName(group)}"`;
    if (!await confirmDialog(`Delete ${what} and its ${count} tab(s)? You can restore it from the Recycle bin${state.binDays > 0 ? ` for ${state.binDays} days` : ''}.`, 'Delete'))
        return;
    await runBg({ type: 'mirrorDelete', folderId: folder.id }, `"${displayName(group)}" is in the Recycle bin`);
}

/**
 * "Add tabs from <device>" items: for a window that also exists on other devices, bring in the tabs this one lacks.
 * @param {Group} group
 * @param {{ windowId?: WindowId, folderId?: BNodeId }} target
 * @returns {{ label: string, run: () => any }[]}
 */
function mergeItems(group, target) {
    return group.others.map(({ device, folder }) => ({
        label: `Add missing tabs from ${device}`,
        run: () => runBg({ type: 'mirrorMerge', sourceFolderId: folder.id, ...target },
            added => added ? `Added ${added} tab(s) from ${device}` : `Nothing new on ${device}`),
    }));
}

/**
 * @param {Group} group
 * @param {{ windowId?: WindowId, folderId?: BNodeId }} target
 */
function removeDuplicates(group, target) {
    return runBg({ type: 'mirrorRemoveDuplicates', ...target },
        removed => removed ? `Removed ${removed} duplicate tab(s) from "${displayName(group)}"` : 'No duplicates found');
}

/**
 * Show a saved window's earlier versions (kept on this device) and let one be put back.
 * @param {Group} group
 */
async function showVersions(group) {
    const versions = await browser.runtime.sendMessage({ type: 'historyVersions', lsid: group.lsid }).catch(() => []) ?? [];
    const rows = versions.map(version => {
        const actions = [{ label: 'Open', title: 'Open this version as an unsaved window', run: () => runBg({ type: 'historyRestoreVersion', lsid: group.lsid, time: version.time, mode: 'copy' }) }];
        if (group.open)
            actions.push({ label: 'Add missing', title: 'Open the tabs from this version that the window no longer has', run: () => runBg({ type: 'historyRestoreVersion', lsid: group.lsid, time: version.time, mode: 'add' }, n => `Added ${n} tab(s)`) });
        else
            actions.push({ label: 'Restore', title: 'Make the saved window match this version (the current tabs are kept as a version too)', run: () => runBg({ type: 'historyRestoreVersion', lsid: group.lsid, time: version.time, mode: 'replace' }, `Restored "${displayName(group)}" to ${new Date(version.time).toLocaleString()}`) });
        return {
            text: `${new Date(version.time).toLocaleString()} · ${version.tabs.length} tab(s)`,
            detail: version.tabs.slice(0, 6).map(tab => tab.title.replace(/\s*\{.*\}$/, '') || tab.url).join(' · ') + (version.tabs.length > 6 ? ' …' : ''),
            actions,
        };
    });
    listDialog(`Version history: ${displayName(group)}`,
        rows.length ? 'Earlier tabs of this window, kept on this computer for 30 days.' : 'No earlier versions yet. Versions are kept as the window changes (at most every 15 minutes, and right away if many tabs close at once).',
        rows);
}

/**
 * @param {Group} group
 * @returns {{ windowId?: WindowId, folderId?: BNodeId }?} How the background refers to this window
 */
function windowRef(group) {
    if (group.open) return { windowId: group.open.id };
    const folder = group.ownFolder ?? group.importFolder ?? group.others[0]?.folder;
    return folder ? { folderId: folder.id } : null;
}

/**
 * Pick other windows and merge them into this one.
 * @param {Group} target
 */
async function mergeInto(target) {
    const candidates = state.groups.filter(group => group !== target && windowRef(group)
        && !(target.ownFolder && group.open?.incognito)); // Private tabs aren't saved
    if (!candidates.length)
        return showStatus('No other windows to merge');
    const describe = group => [
        group.open ? (group.open.incognito ? 'open, private' : 'open') : group.importFolder ? 'needs setup' : group.stashed ? 'stashed' : group.ownFolder ? 'closed' : `on ${group.others.map(o => o.device).join(', ')}`,
        `${tabCount(group)} tab(s)`,
    ].join(' · ');
    const picked = await pickDialog(`Merge into "${displayName(target)}"`,
        'Tabs move into this window (tabs it already has are skipped). The merged windows close, and their saved copies go to the Recycle bin. Other computers’ copies are only copied from.',
        candidates.map(group => ({ value: group, text: displayName(group), detail: describe(group) })), 'Merge');
    if (!picked?.length)
        return;
    await runBg({ type: 'mirrorMergeWindows', sources: picked.map(windowRef), target: windowRef(target) },
        ({ added, merged }) => `Merged ${merged} window(s) into "${displayName(target)}": ${added} tab(s) added`);
}

/**
 * A dialog with checkboxes. Resolves with the chosen values, or null if cancelled.
 * @template T
 * @param {string} title
 * @param {string} text
 * @param {{ value: T, text: string, detail?: string }[]} options
 * @param {string} okLabel
 * @returns {Promise<T[]?>}
 */
function pickDialog(title, text, options, okLabel) {
    return new Promise(resolve => {
        const $overlay = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
        const close = result => { $overlay.remove(); removeEventListener('keydown', onKey, true); resolve(result); };
        const onKey = event => { if (event.key === 'Escape') { close(null); event.stopImmediatePropagation(); } };
        const $list = h('div', { class: 'vlist' });
        const $boxes = options.map(option => {
            const $box = /** @type {HTMLInputElement} */ (h('input', { type: 'checkbox' }));
            $list.append(h('label', { class: 'vrow pick' }, $box,
                h('div', { class: 'vtext' }, h('div', { text: option.text }), option.detail ? h('div', { class: 'tag', text: option.detail }) : null)));
            return $box;
        });
        const $ok = /** @type {HTMLButtonElement} */ (h('button', { type: 'button', class: 'primary', text: okLabel, disabled: true }));
        const $cancel = h('button', { type: 'button', text: 'Cancel' });
        $list.addEventListener('change', () => {
            const n = $boxes.filter($b => $b.checked).length;
            $ok.disabled = !n;
            $ok.textContent = n ? `${okLabel} ${n}` : okLabel;
        });
        $ok.addEventListener('click', () => close(options.filter((_, i) => $boxes[i].checked).map(o => o.value)));
        $cancel.addEventListener('click', () => close(null));
        $overlay.addEventListener('click', event => event.target === $overlay && close(null));
        $overlay.append(h('div', { class: 'box wide' }, h('h3', { text: title }), h('p', { class: 'muted', text }), $list, h('div', { class: 'buttons' }, $cancel, $ok)));
        document.body.append($overlay);
        addEventListener('keydown', onKey, true);
        $boxes[0]?.focus();
    });
}

/**
 * A dialog with a list of rows, each with its own buttons. Closes when a button is used.
 * @param {string} title
 * @param {string} text
 * @param {{ text: string, detail?: string, actions: { label: string, title?: string, run: () => any }[] }[]} rows
 */
function listDialog(title, text, rows) {
    const $overlay = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
    const close = () => { $overlay.remove(); removeEventListener('keydown', onKey, true); };
    const onKey = event => { if (event.key === 'Escape') { close(); event.stopImmediatePropagation(); } };
    const $list = h('div', { class: 'vlist' });
    for (const row of rows) {
        const $buttons = h('span', { class: 'gactions' });
        for (const action of row.actions) {
            const $b = h('button', { type: 'button', title: action.title, text: action.label });
            $b.addEventListener('click', () => { close(); action.run(); });
            $buttons.append($b);
        }
        $list.append(h('div', { class: 'vrow' },
            h('div', { class: 'vtext' }, h('div', { text: row.text }), row.detail ? h('div', { class: 'tag', text: row.detail }) : null),
            $buttons));
    }
    const $close = h('button', { type: 'button', text: 'Close' });
    $close.addEventListener('click', close);
    $overlay.addEventListener('click', event => event.target === $overlay && close());
    $overlay.append(h('div', { class: 'box wide' }, h('h3', { text: title }), h('p', { class: 'muted', text }), $list, h('div', { class: 'buttons' }, $close)));
    document.body.append($overlay);
    addEventListener('keydown', onKey, true);
    $close.focus();
}

// ─── Backup ─────────────────────────────────────────────────────────────────

async function exportBackup() {
    const backup = await browser.runtime.sendMessage({ type: 'backupExport' });
    const blob = new Blob([JSON.stringify(backup, null, 1)], { type: 'application/json' });
    const $a = h('a', { href: URL.createObjectURL(blob), download: `live-sessions-backup-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append($a);
    $a.click();
    $a.remove();
    setTimeout(() => URL.revokeObjectURL($a.href), 10000);
    showStatus('Backup saved to your downloads');
}

function importBackup() {
    const $file = /** @type {HTMLInputElement} */ (h('input', { type: 'file', accept: '.json,application/json' }));
    $file.addEventListener('change', async () => {
        const file = $file.files?.[0];
        if (!file)
            return;
        let backup;
        try {
            backup = JSON.parse(await file.text());
        } catch {
            return showStatus('That file is not a Live Sessions backup');
        }
        runBg({ type: 'backupImport', backup },
            count => count ? `Brought in ${count} window(s). They're under "Needs setup": set up the ones you want to keep.` : 'No windows found in that backup');
    });
    $file.click();
}

async function emptyBin() {
    if (await confirmDialog(`Delete all ${state.trash.length} window(s) in the Recycle bin forever? This can't be undone.`, 'Empty'))
        runBg({ type: 'historyForget' }, 'The Recycle bin is empty');
}

/** Items for the toolbar's ⋯ menu. */
function toolsMenuItems() {
    const items = [];
    if (!isWide()) {
        items.push({ label: 'Expand all windows', run: () => setAllExpanded(true) });
        items.push({ label: 'Collapse all windows', run: () => setAllExpanded(false) });
    }
    items.push(
        { label: 'Section order…', run: sectionOrderDialog },
        { label: 'Export backup', run: exportBackup },
        { label: 'Import backup…', run: importBackup },
    );
    if (state.trash.length) {
        items.push({ label: 'Empty Recycle bin…', danger: true, run: emptyBin });
    }
    return items;
}

/**
 * Show or hide the tabs of every window.
 * @param {boolean} expand
 */
function setAllExpanded(expand) {
    state.expanded = new Set(expand ? state.groups.map(group => group.key) : []);
    saveExpanded();
    render();
}

/**
 * Turn an imported folder into one of this device's saved windows: ask for a name (suggesting one), then let the background
 * move it into this device's folder and tag it.
 * @param {Group} group
 */
async function setUp(group) {
    const name = await promptDialog(
        `Name this window to keep it saved with Live Sessions. Its ${tabCount(group)} tab(s) stay as they are${group.importedFrom ? `, and it moves out of "${group.importedFrom}" into this computer's folder` : ''}.`,
        'Set up', { value: suggestName(group.name), placeholder: 'Window name' });
    if (!Name.validify(name ?? ''))
        return;
    await browser.runtime.sendMessage({ type: 'mirrorAdopt', folderId: group.importFolder.id, name })
        .catch(e => showStatus(`Could not set up: ${e.message}`));
}

/**
 * Suggest a readable name for an imported folder, e.g. Tab Stash's "saved-2024-05-01T12:00:00.000Z" -> "Saved 1 May 2024".
 * @param {string} title
 * @returns {string}
 */
function suggestName(title) {
    const match = title.match(/^saved-(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)$/);
    const date = match && new Date(match[1]);
    if (date && !isNaN(date))
        return `Saved ${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
    return title;
}

/** @param {Group} group @returns {boolean} */
const canRename = group => !!(group.open || group.ownFolder || group.loose);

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
    if (group.loose) { // Naming keeps it as a saved window (even with the suggested name)
        if (name)
            await browser.runtime.sendMessage({ type: 'looseKeep', id: group.loose.id, name });
        return;
    }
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
    await browser.bookmarks.update(group.ownFolder.id, { title: folderTitle(name, group.lsid, { ...group.meta, stashed: group.stashed, unnamed: false }) });
}

/**
 * Start renaming a window by its key (used from the ⋯ menu, after the page has re-rendered).
 * @param {string} key
 */
function startRenameByKey(key) {
    const group = groupsByKey.get(key);
    let $head = document.querySelector(`#pane .ghead[data-group="${CSS.escape(key)}"]`);
    if (!$head && isWide()) {
        state.activeGroupKey = key;
        render();
        $head = document.querySelector(`#pane .ghead[data-group="${CSS.escape(key)}"]`);
    }
    const $name = $head?.querySelector('.gname');
    if (group && $name)
        startRename(group, $name);
}

/**
 * Stash a window: it's saved, closed, and listed under "Stashed". An unnamed window is named first.
 * @param {Group} group
 */
async function stashWindow(group) {
    if (!group.name) {
        const name = await promptDialog('Name this window to stash it. Stashed windows are kept under "Stashed" and can be reopened any time.', 'Name and stash', { value: activeTabTitle(group) });
        if (!Name.validify(name ?? ''))
            return;
        await commitRename(group, name);
    }
    showStatus(`Stashing "${displayName(group)}"…`);
    await browser.runtime.sendMessage({ type: 'mirrorStash', windowId: group.open.id })
        .then(hideStatus, e => showStatus(`Could not stash: ${e.message}`));
}

/**
 * @param {Group} group
 * @param {boolean} stashed
 */
const setStashed = (group, stashed) => browser.runtime.sendMessage({ type: 'mirrorSetStashed', folderId: group.ownFolder.id, stashed })
    .catch(e => showStatus(e.message));

/**
 * @param {Group} group
 * @param {{ until?: number, note?: string, clearWoke?: boolean }} info
 */
const setStashInfo = (group, info) => browser.runtime.sendMessage({ type: 'mirrorSetStashInfo', folderId: group.ownFolder.id, ...info })
    .catch(e => showStatus(e.message));

/**
 * Stash an open or closed window, or change a stashed one, with an optional snooze and note.
 * @param {Group} group
 */
async function stashDialog(group) {
    const verb = group.stashed ? 'Save' : 'Stash';
    const result = await snoozeDialog(group.stashed ? `“${displayName(group)}”` : `Stash “${displayName(group)}”`,
        group.stashed ? 'Snooze it to have it come back by itself, and add a note to remember why you kept it.'
            : 'It closes and stays under Stashed until you open it. Snooze it to have it come back by itself.',
        verb, { until: group.meta.until, note: group.meta.note });
    if (!result)
        return;
    if (group.loose) {
        const name = await promptDialog('Name this window to stash it.', 'Name and stash', { value: group.name });
        if (!Name.validify(name ?? ''))
            return;
        await runBg({ type: 'looseKeep', id: group.loose.id, name, stashed: true, until: result.until || undefined, note: result.note || undefined });
    } else if (group.open) {
        if (!group.name) {
            const name = await promptDialog('Name this window to stash it.', 'Name and stash', { value: activeTabTitle(group) });
            if (!Name.validify(name ?? ''))
                return;
            await commitRename(group, name);
        }
        showStatus(`Stashing "${displayName(group)}"…`);
        await browser.runtime.sendMessage({ type: 'mirrorStash', windowId: group.open.id, until: result.until || undefined, note: result.note || undefined })
            .then(hideStatus, e => showStatus(`Could not stash: ${e.message}`));
    } else if (group.stashed) {
        await setStashInfo(group, { until: result.until, note: result.note });
    } else {
        await browser.runtime.sendMessage({ type: 'mirrorSetStashed', folderId: group.ownFolder.id, stashed: true, until: result.until || undefined, note: result.note || undefined })
            .catch(e => showStatus(e.message));
    }
    if (result.until)
        showStatus(`Back ${formatWhen(result.until)}`);
}

/**
 * Ask for a snooze time and a note.
 * @param {string} title
 * @param {string} text
 * @param {string} okLabel
 * @param {{ until?: number, note?: string }} current
 * @returns {Promise<{ until: number, note: string }?>} `until` 0 = no snooze
 */
function snoozeDialog(title, text, okLabel, current) {
    return new Promise(resolve => {
        const $overlay = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
        const close = result => { $overlay.remove(); removeEventListener('keydown', onKey, true); resolve(result); };
        const onKey = event => { if (event.key === 'Escape') { close(null); event.stopImmediatePropagation(); } };
        const choices = [{ id: 'none', label: 'No snooze', time: 0 }, ...snoozePresets(), { id: 'pick', label: 'Pick a date…', time: -1 }];
        const hasCurrent = current.until > Date.now();
        if (hasCurrent)
            choices.splice(1, 0, { id: 'keep', label: `Keep: back ${formatWhen(current.until)}`, time: current.until });
        const $list = h('div', { class: 'vlist snoozeList', role: 'radiogroup', 'aria-label': 'Snooze' });
        const $date = /** @type {HTMLInputElement} */ (h('input', { type: 'datetime-local', class: 'snoozeDate', min: toLocalInput(Date.now()), value: toLocalInput(hasCurrent ? current.until : Date.now() + 86400000), 'aria-label': 'Date and time' }));
        const $radios = choices.map((choice, i) => {
            const $radio = /** @type {HTMLInputElement} */ (h('input', { type: 'radio', name: 'snooze', value: choice.id, checked: hasCurrent ? choice.id === 'keep' : i === 0 }));
            $list.append(h('label', { class: 'vrow pick' }, $radio,
                h('div', { class: 'vtext' }, h('div', { text: choice.label }), choice.time > 0 && choice.id !== 'keep' ? h('div', { class: 'tag', text: formatWhen(choice.time) }) : null),
                choice.id === 'pick' ? $date : null));
            return $radio;
        });
        $date.addEventListener('focus', () => { $radios.at(-1).checked = true; });
        const $note = /** @type {HTMLInputElement} */ (h('input', { type: 'text', class: 'noteInput', maxlength: String(NOTE_MAX), placeholder: 'Note (optional): why you kept it, what to do next', value: current.note ?? '', 'aria-label': 'Note' }));
        const $ok = h('button', { type: 'button', class: 'primary', text: okLabel });
        const $cancel = h('button', { type: 'button', text: 'Cancel' });
        const submit = () => {
            const choice = choices[$radios.findIndex($r => $r.checked)] ?? choices[0];
            let until = choice.time;
            if (choice.id === 'pick') {
                until = $date.value ? new Date($date.value).getTime() : NaN;
                if (!(until > Date.now())) {
                    $date.focus();
                    $date.setCustomValidity('Pick a time in the future');
                    $date.reportValidity();
                    return;
                }
            }
            close({ until, note: $note.value.trim() });
        };
        $date.addEventListener('input', () => $date.setCustomValidity(''));
        $ok.addEventListener('click', submit);
        $note.addEventListener('keydown', event => { if (event.key === 'Enter') submit(); });
        $cancel.addEventListener('click', () => close(null));
        $overlay.addEventListener('click', event => event.target === $overlay && close(null));
        $overlay.append(h('div', { class: 'box wide' }, h('h3', { text: title }), h('p', { class: 'muted', text }), $note, $list, h('div', { class: 'buttons' }, $cancel, $ok)));
        document.body.append($overlay);
        addEventListener('keydown', onKey, true);
        $note.focus();
    });
}

/**
 * @param {Section[]} order
 */
async function saveSectionOrder(order) {
    state.sectionOrder = cleanSectionOrder(order);
    render();
    await Promise.all([browser.storage.local.set({ section_order: state.sectionOrder }), browser.storage.session?.set({ section_order: state.sectionOrder })]).catch(() => {});
}

/** Let the user put the sections (Open, Needs setup, Stashed, Closed, Recycle bin) in any order. */
function sectionOrderDialog() {
    let order = [...state.sectionOrder];
    const $overlay = h('div', { class: 'overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Section order' });
    const close = () => { $overlay.remove(); removeEventListener('keydown', onKey, true); };
    const onKey = event => { if (event.key === 'Escape') { close(); event.stopImmediatePropagation(); } };
    const $list = h('div', { class: 'vlist' });
    const draw = focusIndex => {
        $list.replaceChildren();
        order.forEach((category, i) => {
            const $up = h('button', { type: 'button', text: '↑', title: 'Move up', 'aria-label': `Move ${HEADINGS[category]} up`, disabled: i === 0 });
            const $down = h('button', { type: 'button', text: '↓', title: 'Move down', 'aria-label': `Move ${HEADINGS[category]} down`, disabled: i === order.length - 1 });
            const move = by => { const [c] = order.splice(i, 1); order.splice(i + by, 0, c); draw(i + by); };
            $up.addEventListener('click', () => move(-1));
            $down.addEventListener('click', () => move(1));
            $list.append(h('div', { class: 'vrow' }, h('div', { class: 'vtext', text: HEADINGS[category] }), h('span', { class: 'gactions' }, $up, $down)));
        });
        if (focusIndex !== undefined)
            $list.children[focusIndex]?.querySelector('button:not([disabled])')?.focus();
    };
    draw();
    const $reset = h('button', { type: 'button', text: 'Reset' });
    const $ok = h('button', { type: 'button', class: 'primary', text: 'Save' });
    const $cancel = h('button', { type: 'button', text: 'Cancel' });
    $reset.addEventListener('click', () => { order = [...DEFAULT_SECTION_ORDER]; draw(); });
    $cancel.addEventListener('click', close);
    $ok.addEventListener('click', () => {
        close();
        saveSectionOrder(order);
    });
    $overlay.addEventListener('click', event => event.target === $overlay && close());
    $overlay.append(h('div', { class: 'box' }, h('h3', { text: 'Section order' }), h('p', { class: 'muted', text: 'Choose the order of the lists, here and in the toolbar panel. You can also drag a heading.' }), $list, h('div', { class: 'buttons' }, $reset, $cancel, $ok)));
    document.body.append($overlay);
    addEventListener('keydown', onKey, true);
}

/**
 * Close an open window. Named windows stay saved (under "Closed windows"); unnamed ones are gone, so ask first.
 * @param {Group} group
 */
async function closeWindow(group) {
    if (group.open.incognito) {
        const count = tabCount(group);
        if (count > 1 && !await confirmDialog(`Private windows aren't saved. Close it and its ${count} tabs?`, 'Close window'))
            return;
    }
    const name = displayName(group);
    await browser.windows.remove(group.open.id);
    showStatus(`Closed "${name}"`, { label: 'Undo', run: async () => {
        const [entry] = (await browser.sessions.getRecentlyClosed({ maxResults: 1 })).filter(e => e.window);
        if (entry)
            await browser.sessions.restore(entry.window.sessionId);
        else
            showStatus('Could not reopen it: Firefox no longer has it');
    } });
}

/**
 * Move the selected tabs to the end of a window (open or closed), then switch to it if it's open.
 * @param {Group} group
 */
async function bringSelected(group) {
    const items = selectedItems();
    const section = mainSection(group);
    if (!items.length || !section)
        return;
    await moveItems(items, section, -1).catch(e => showStatus(`Move failed: ${e.message}`));
    state.selected.clear();
    updateSelectionUI();
    if (group.open)
        browser.windows.update(group.open.id, { focused: true });
}

/**
 * Create a new window, optionally named, optionally taking the selected tabs with it.
 * @param {{ incognito?: boolean, withSelected?: boolean }} options
 */
async function newWindow({ incognito = false, withSelected = false } = {}) {
    const items = withSelected ? selectedItems() : [];
    const what = incognito ? 'private window' : 'window';
    const text = withSelected
        ? `Move ${items.length} selected tab(s) to a new ${what}. Name it to keep it saved (optional):`
        : `New ${what}. Name it to keep it saved (optional):`;
    const name = await promptDialog(text, 'Create', { placeholder: incognito ? 'Private windows are never saved' : 'Window name' });
    if (name === null)
        return;
    const nameMap = new Name.NameMap();
    for (const g of state.groups)
        if (g.open)
            nameMap.set(g.open.id, g.name);
    const validName = Name.validify(name);
    await browser.runtime.sendMessage({
        type: 'managerNewWindow',
        name: validName ? nameMap.uniquify(validName) : '',
        incognito,
        tabIds: items.filter(item => item.kind === 'tab').map(item => item.id),
        bookmarkIds: items.filter(item => item.kind === 'bm').map(item => item.id),
    }).catch(e => showStatus(`Could not create window: ${e.message}`));
    // Saved tabs that moved out of this device's folders now live in the new window
    for (const item of items)
        if (item.kind === 'bm' && item.section.target)
            await browser.bookmarks.remove(item.id).catch(() => {});
    state.selected.clear();
    updateSelectionUI();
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
            if (action === 'mute')
                return browser.tabs.update(item.id, { muted: !item.muted });
        }
        const group = groupsByKey.get($head?.dataset.group);
        if (!group)
            return;
        switch (action) {
            case 'focusWindow': return browser.windows.update(group.open.id, { focused: true }).then(doneInPanel);
            case 'reopen': return reopen(group).then(doneInPanel);
            case 'moveTabHere': return moveCurrentTab(group, event.shiftKey);
            case 'moveTabAndGo': return moveCurrentTab(group, true);
            case 'setup': return setUp(group);
            case 'menu': return openMenu(groupMenuItems(group), $action);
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

    if ($head && $target.closest('.gpick')) {
        toggleGroupPick($head.dataset.group, event.shiftKey);
        return;
    }
    if ($head && !$target.closest('input') && (event.ctrlKey || event.metaKey || (event.shiftKey && state.selectedGroups.size))) {
        toggleGroupPick($head.dataset.group, event.shiftKey);
        return;
    }
    if ($head && !$target.closest('input')) {
        const key = $head.dataset.group;
        const group = groupsByKey.get(key);
        if ($target.closest('.caret') && !isWide()) { // ▸ shows or hides the tabs
            state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key);
            saveExpanded();
            render();
            return;
        }
        if (IS_PANEL) { // In the panel a click switches
            if (group && !group.importFolder)
                activateGroup(group);
            return;
        }
        // Second click on the same window soon after: a double-click, which switches (or reopens). (Firefox loses
        // the real dblclick event when a click redraws the list.)
        const now = Date.now();
        const double = lastHeadClick.key === key && now - lastHeadClick.time < DOUBLE_CLICK_MS;
        lastHeadClick = double ? { key: '', time: 0 } : { key, time: now };
        if (double) {
            if (group && !group.importFolder)
                activateGroup(group);
            return;
        }
        state.chosenKey = key; // A click selects the window
        if (isWide() && $head.closest('#nav')) {
            state.activeGroupKey = key;
            render();
            return;
        }
        updateSelectionUI();
    }
});

/**
 * Select or unselect a window. With Shift, select every window between the last one clicked and this one.
 * @param {string} key
 * @param {boolean} range
 */
function toggleGroupPick(key, range) {
    if (range && state.lastClickedGroup) {
        const keys = [...document.querySelectorAll('.ghead[data-group]:not(.title)')].map($h => $h.dataset.group);
        const [a, b] = [keys.indexOf(state.lastClickedGroup), keys.indexOf(key)].sort((x, y) => x - y);
        if (a !== -1)
            keys.slice(a, b + 1).forEach(k => state.selectedGroups.add(k));
    } else {
        state.selectedGroups.has(key) ? state.selectedGroups.delete(key) : state.selectedGroups.add(key);
    }
    state.lastClickedGroup = key;
    updateSelectionUI();
}

/**
 * Keyboard on a window header: Enter goes to it (Shift+Enter in the panel: take this tab along), Space opens or closes its
 * tab list (or selects it, with Ctrl), arrows move between windows.
 * @param {KeyboardEvent} event
 * @param {HTMLElement} $head
 */
function onHeadKey(event, $head) {
    const group = groupsByKey.get($head.dataset.group);
    if (!group)
        return;
    const key = group.key;
    const expandable = !isWide() && !$head.classList.contains('title') && !isSearching();
    switch (event.key) {
        case 'ArrowDown': case 'ArrowUp': case 'Home': case 'End': moveFocus($head, event.key); break;
        case 'ArrowRight':
            if (expandable && !state.expanded.has(key)) {
                state.expanded.add(key);
                saveExpanded();
                render();
            } else {
                moveFocus($head, 'ArrowDown');
            }
            break;
        case 'ArrowLeft':
            if (expandable && state.expanded.has(key)) {
                state.expanded.delete(key);
                saveExpanded();
                render();
            }
            break;
        case 'Enter':
            if (IS_PANEL && event.shiftKey && group.open && group.open.id !== state.currentWindowId)
                moveCurrentTab(group, true);
            else if (group.open)
                browser.windows.update(group.open.id, { focused: true }).then(doneInPanel);
            else if (group.importFolder)
                setUp(group);
            else
                reopen(group).then(doneInPanel);
            break;
        case ' ':
            if (event.ctrlKey || event.metaKey) toggleGroupPick(group.key, false);
            else if (expandable) $head.querySelector('.caret')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            else $head.click();
            break;
        case 'ContextMenu': {
            const rect = $head.getBoundingClientRect();
            openMenu(groupMenuItems(group), null, rect.left + 20, rect.bottom);
            break;
        }
        default: return;
    }
    event.preventDefault();
}

/** @returns {boolean} Whether a search is showing (every match is unfolded then) */
const isSearching = () => !!state.query;

/** Window headers and tab rows the keyboard can move through, in screen order. @returns {HTMLElement[]} */
const focusables = () => [...document.querySelectorAll('#main .ghead[tabindex="0"], #main .row')];

/**
 * Move the keyboard focus to the next or previous window or tab (Up from the top goes to the search box).
 * @param {HTMLElement} $from
 * @param {string} key - ArrowDown, ArrowUp, Home or End
 */
function moveFocus($from, key) {
    const list = focusables();
    const i = list.indexOf($from);
    const $to = key === 'Home' ? list[0] : key === 'End' ? list.at(-1) : key === 'ArrowDown' ? list[i + 1] : list[i - 1];
    if ($to)
        $to.focus();
    else if (key === 'ArrowUp')
        $search.focus();
    $to?.scrollIntoView({ block: 'nearest' });
}

/**
 * Keyboard on a tab: Enter goes to it, Delete closes it (or the selected tabs), Space selects it, Left goes to its window.
 * @param {KeyboardEvent} event
 * @param {HTMLElement} $row
 */
function onRowKey(event, $row) {
    const item = itemsByKey.get($row.dataset.key);
    if (!item)
        return;
    switch (event.key) {
        case 'ArrowDown': case 'ArrowUp': case 'Home': case 'End': moveFocus($row, event.key); break;
        case 'ArrowLeft': {
            const $gbody = $row.closest('.gbody');
            /** @type {HTMLElement?} */ (document.querySelector(`#main .ghead[tabindex="0"][data-group="${CSS.escape($gbody?.dataset.group ?? '')}"]`))?.focus();
            break;
        }
        case 'Enter': goTo(item); break;
        case 'Delete': closeItems(state.selected.has(item.key) ? selectedItems() : [item]); break;
        case ' ':
            state.selected.has(item.key) ? state.selected.delete(item.key) : state.selected.add(item.key);
            state.lastClickedKey = item.key;
            updateSelectionUI();
            break;
        default: return;
    }
    event.preventDefault();
}

// Middle-click a tab: close it, as in Firefox's tab bar
document.addEventListener('mousedown', event => {
    if (event.button === 1 && /** @type {HTMLElement} */ (event.target).closest('.row'))
        event.preventDefault(); // No autoscroll
});
document.addEventListener('auxclick', event => {
    const $row = /** @type {HTMLElement} */ (event.target).closest('.row');
    const item = $row && event.button === 1 && itemsByKey.get($row.dataset.key);
    if (item && item.section.target && !$row.querySelector('input'))
        closeItems([item]);
});

document.addEventListener('contextmenu', event => {
    const $head = /** @type {HTMLElement} */ (event.target).closest('.ghead');
    const group = $head && !(/** @type {HTMLElement} */ (event.target).closest('input')) && groupsByKey.get($head.dataset.group);
    if (!group)
        return;
    event.preventDefault();
    openMenu(groupMenuItems(group), null, event.clientX, event.clientY);
});

const DOUBLE_CLICK_MS = 450;
/** @type {{ key: string, time: number }} */ let lastHeadClick = { key: '', time: 0 };

/**
 * Switch to an open window, or reopen a closed or stashed one. (Click in the panel, double-click elsewhere.)
 * @param {Group} group
 * @returns {Promise<any>}
 */
function activateGroup(group) {
    if (group.open)
        return browser.windows.update(group.open.id, { focused: true }).then(doneInPanel);
    return reopen(group).then(doneInPanel);
}

document.addEventListener('keydown', event => {
    const $head = /** @type {HTMLElement} */ (event.target).closest?.('.ghead[tabindex="0"]');
    if (event.key === 'F2' && !(event.target instanceof HTMLInputElement)) { // Rename the focused or selected window
        const key = $head?.dataset.group ?? state.chosenKey;
        if (key && groupsByKey.has(key) && canRename(groupsByKey.get(key))) {
            event.preventDefault(); // F2 is also the sidebar's shortcut
            startRenameByKey(key);
            return;
        }
    }
    if ($head && event.target === $head)
        return onHeadKey(event, $head);
    const $row = /** @type {HTMLElement} */ (event.target).closest?.('#main .row');
    if ($row && event.target === $row)
        return onRowKey(event, $row);
    if (event.key === '/' && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement)) {
        $search.focus();
        $search.select();
        event.preventDefault();
        return;
    }
    if (event.target === $search && event.key === 'ArrowDown') {
        /** @type {HTMLElement?} */ (document.querySelector('.ghead[tabindex="0"]'))?.focus();
        event.preventDefault();
        return;
    }
    if (event.target instanceof HTMLInputElement && event.target !== $search)
        return;
    if (event.key === 'Delete' && state.selected.size && event.target !== $search)
        closeItems(selectedItems());
    else if (event.key === 'Escape') {
        if (state.selectedGroups.size) {
            clearGroupSelection();
        } else if (state.selected.size) {
            state.selected.clear();
            updateSelectionUI();
        } else if ($search.value) {
            $search.value = '';
            state.query = '';
            render();
        }
    }
});

$search.addEventListener('keydown', event => {
    if (event.key !== 'Enter')
        return;
    const $first = /** @type {HTMLElement?} */ (document.querySelector('.ghead[tabindex="0"]'));
    if ($first)
        onHeadKey(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: event.shiftKey }), $first);
});
$search.addEventListener('input', () => {
    state.query = $search.value.trim();
    render();
});
$('closeSelected').addEventListener('click', () => closeItems(selectedItems()));
$('moveSelected').addEventListener('click', () => newWindow({ withSelected: true }));
$('clearSelected').addEventListener('click', () => { state.selected.clear(); updateSelectionUI(); });
$('newWindow').addEventListener('click', () => newWindow());
$('newPrivate').addEventListener('click', () => newWindow({ incognito: true }));
$('settings').addEventListener('click', () => browser.runtime.sendMessage({ type: 'settings' }).then(doneInPanel));
$('tools').addEventListener('click', event => openMenu(toolsMenuItems(), /** @type {HTMLElement} */ (event.currentTarget)));
$('help').addEventListener('click', () => browser.runtime.sendMessage({ type: 'help' }).then(doneInPanel));
$sort.addEventListener('change', () => {
    state.sort = /** @type {SortMode} */ ($sort.value);
    saveSort();
    render();
});
$('openPage').addEventListener('click', () => browser.runtime.sendMessage({ type: 'openManager' }).then(doneInPanel));
browser.runtime.onMessage.addListener(message => {
    if (message?.type === 'managerFocusSearch' && !IS_PAGE) {
        $search.focus();
        $search.select();
    }
});
$('openSidebar').addEventListener('click', () => browser.sidebarAction.open().then(doneInPanel, () => {}));

/** @returns {Item[]} */
const selectedItems = () => [...state.selected].map(key => itemsByKey.get(key)).filter(Boolean);


// ─── Drag and drop ──────────────────────────────────────────────────────────

const DRAG_TYPE = 'application/x-live-sessions';
/** @type {Item[]} */ let dragItems = [];
/** @type {HTMLElement?} */ let $dropMarker = null;

/** Window being dragged to a new place in the list. @type {Group?} */ let dragGroup = null;
const GROUP_DRAG_TYPE = 'application/x-live-sessions-window';

/** Section heading being dragged to a new place. @type {Section?} */ let dragSection = null;
const SECTION_DRAG_TYPE = 'application/x-live-sessions-section';

/**
 * @param {DragEvent} event
 * @returns {{ category: Section, before: boolean, $head: HTMLElement }?}
 */
function sectionDropTargetAt(event) {
    const $head = /** @type {HTMLElement} */ (event.target).closest?.('.listHeading[data-category]');
    const category = /** @type {Section} */ ($head?.dataset.category);
    if (!category || category === dragSection)
        return null;
    const rect = $head.getBoundingClientRect();
    return { category, before: event.clientY < rect.top + rect.height / 2, $head };
}

document.addEventListener('dragstart', event => {
    const $target = /** @type {HTMLElement} */ (event.target);
    const $section = $target.closest?.('.listHeading[data-category]');
    if ($section) {
        dragSection = /** @type {Section} */ ($section.dataset.category);
        closeMenu();
        state.dragging = true;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(SECTION_DRAG_TYPE, dragSection);
        return;
    }
    const $row = $target.closest?.('.row');
    if (!$row) {
        const $head = $target.closest?.('.ghead');
        dragGroup = $head && !$target.closest('input') ? groupsByKey.get($head.dataset.group) ?? null : null;
        if (!dragGroup)
            return;
        closeMenu();
        state.dragging = true;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData(GROUP_DRAG_TYPE, dragGroup.key);
        return;
    }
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
    dragSection = null;
    state.dragging = false;
    dragItems = [];
    dragGroup = null;
    clearDropMarker();
    flushPendingRefresh();
});

document.addEventListener('dragover', event => {
    if (dragSection) {
        const drop = sectionDropTargetAt(event);
        clearDropMarker();
        if (!drop)
            return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        $dropMarker = drop.$head;
        $dropMarker.classList.add(drop.before ? 'dropBefore' : 'dropAfter');
        return;
    }
    if (dragGroup) {
        const drop = groupDropTargetAt(event);
        clearDropMarker();
        if (!drop)
            return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        $dropMarker = drop.$head;
        $dropMarker.classList.add(drop.before ? 'dropBefore' : 'dropAfter');
        return;
    }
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
    if (dragSection) {
        const drop = sectionDropTargetAt(event);
        clearDropMarker();
        const moving = dragSection;
        dragSection = null;
        state.dragging = false;
        if (!drop)
            return;
        event.preventDefault();
        const order = state.sectionOrder.filter(c => c !== moving);
        order.splice(order.indexOf(drop.category) + (drop.before ? 0 : 1), 0, moving);
        await saveSectionOrder(order);
        flushPendingRefresh();
        return;
    }
    if (dragGroup) {
        const drop = groupDropTargetAt(event);
        clearDropMarker();
        const group = dragGroup;
        dragGroup = null;
        state.dragging = false;
        if (!drop)
            return;
        event.preventDefault();
        moveGroup(group, drop.group, drop.before);
        flushPendingRefresh();
        return;
    }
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

/**
 * Where a dragged window would land: before or after another window of the same kind (open, closed or stashed).
 * @param {DragEvent} event
 * @returns {{ group: Group, before: boolean, $head: HTMLElement }?}
 */
function groupDropTargetAt(event) {
    const $head = /** @type {HTMLElement} */ (event.target).closest?.('.ghead:not(.title)');
    const group = $head && groupsByKey.get($head.dataset.group);
    if (!group || group === dragGroup || categoryOf(group) !== categoryOf(dragGroup))
        return null;
    const rect = $head.getBoundingClientRect();
    return { group, before: event.clientY < rect.top + rect.height / 2, $head };
}

/**
 * Put a window before/after another in the list. Switches to custom order, starting from the order currently shown.
 * @param {Group} group
 * @param {Group} target
 * @param {boolean} before
 */
function moveGroup(group, target, before) {
    const shown = categoryHeadings().flatMap(([category]) => sortedGroups(category));
    shown.splice(shown.indexOf(group), 1);
    shown.splice(shown.indexOf(target) + (before ? 0 : 1), 0, group);
    const shownKeys = shown.map(orderKey);
    const shownSet = new Set(shownKeys);
    state.order = [...shownKeys, ...state.order.filter(key => !shownSet.has(key))]; // Keep remembered places of windows not listed now
    state.sort = 'custom';
    saveOrder();
    saveSort();
    render();
}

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
                if (index >= 0)
                    index += tabs.length;
            } catch (e) {
                // Firefox won't move tabs between private and normal windows: open copies there, then close the originals
                for (const tab of tabs) {
                    await browser.tabs.create({ windowId: target.windowId, url: tab.url, index: index >= 0 ? index++ : undefined, active: false }).catch(() => {});
                }
                await browser.tabs.remove(tabs.map(t => t.id)).catch(() => {});
            }
        }
        const links = items.filter(item => item.kind === 'link');
        if (links.length) {
            await browser.runtime.sendMessage({ type: 'mirrorOpenLinks', links: links.map(linkData), windowId: target.windowId, index: index >= 0 ? index : undefined }).catch(() => {});
            if (index >= 0)
                index += links.length;
        }
        if (saved.length) {
            await browser.runtime.sendMessage({ type: 'mirrorOpenBookmarks', bookmarkIds: saved.map(b => b.id), windowId: target.windowId, index });
            for (const item of saved)
                if (item.section.target) // This device's: it now lives as a tab
                    await browser.bookmarks.remove(item.id).catch(() => {});
        }
        return;
    }

    // Into a closed or stashed window's folder. Saved with their annotations, so containers, pinning etc. come back.
    let position = index;
    const next = () => position >= 0 ? position++ : undefined;
    for (const item of items) {
        if (item.kind === 'bm' && item.section.target) {
            await browser.bookmarks.move(item.id, { parentId: target.folderId, index: next() });
        } else if (item.kind === 'tab') {
            await browser.runtime.sendMessage({ type: 'panelSaveToFolder', folderId: target.folderId, tabIds: [item.id], index: next() }); // Saves, then closes the tab
        } else {
            await browser.bookmarks.create({ parentId: target.folderId, index: next(), title: item.rawTitle ?? item.title, url: item.url });
        }
    }
}

// ─── Dropping tabs dragged from Firefox's tab bar ─────────────────────────
// A tab dragged from the tab bar arrives as a link. The dragged tab is the selected one in its window, so look it up
// by address among selected tabs; then it moves (or is saved and closed) like a tab dragged inside the list.

/** @param {DragEvent} event @returns {boolean} */
const isLinkDrag = event => {
    const types = [...(event.dataTransfer?.types ?? [])];
    // A drag that started in this list also carries links; it's handled above (and may already be done)
    if (event.defaultPrevented || dragItems.length || dragGroup || dragSection || [DRAG_TYPE, GROUP_DRAG_TYPE, SECTION_DRAG_TYPE].some(type => types.includes(type)))
        return false;
    return types.some(type => type === 'text/x-moz-url' || type === 'text/uri-list');
};

/**
 * @param {DataTransfer} data
 * @returns {Promise<Item[]>} Tabs (or links, when no open tab matches) for moveItems
 */
async function itemsFromLinkDrop(data) {
    const mozUrl = data.getData('text/x-moz-url'); // Lines: url, title, url, title...
    /** @type {{ url: string, title: string }[]} */ const links = [];
    if (mozUrl) {
        const lines = mozUrl.split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 2)
            if (lines[i])
                links.push({ url: lines[i], title: lines[i + 1] || lines[i] });
    } else {
        for (const url of data.getData('text/uri-list').split(/\r?\n/).filter(line => line && !line.startsWith('#')))
            links.push({ url, title: url });
    }
    const selected = await browser.tabs.query({ highlighted: true });
    const used = new Set();
    return links.map(link => {
        const tab = selected.find(tab => tab.url === link.url && !used.has(tab.id));
        if (tab) {
            used.add(tab.id);
            const section = groupsByKey.get(`w:${tab.windowId}`) ? mainSection(groupsByKey.get(`w:${tab.windowId}`)) : null;
            return /** @type {Item} */ ({ key: `t:${tab.id}`, kind: 'tab', id: tab.id, index: tab.index, title: tab.title, url: tab.url, section });
        }
        return /** @type {Item} */ ({ key: `x:${link.url}`, kind: 'link', id: null, index: -1, title: link.title, url: link.url, section: { target: null } });
    });
}

document.addEventListener('dragover', event => {
    if (!isLinkDrag(event))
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
    if (!isLinkDrag(event))
        return;
    const drop = dropTargetAt(event);
    clearDropMarker();
    if (!drop)
        return;
    event.preventDefault();
    const items = await itemsFromLinkDrop(event.dataTransfer);
    if (!items.length)
        return;
    await moveItems(items, drop.section, drop.index).catch(e => showStatus(`Move failed: ${e.message}`));
    refresh();
});
document.addEventListener('dragleave', event => {
    if (!event.relatedTarget && isLinkDrag(event))
        clearDropMarker();
});

// While dragging, scroll the list when near its top or bottom edge
let dragScroll = 0;
document.addEventListener('dragover', event => {
    const box = $pane.getBoundingClientRect();
    const edge = 36;
    const speed = event.clientY < box.top + edge ? -1 : event.clientY > box.bottom - edge ? 1 : 0;
    cancelAnimationFrame(dragScroll);
    if (!speed)
        return;
    const step = () => {
        $pane.scrollTop += speed * 8;
        dragScroll = requestAnimationFrame(step);
    };
    dragScroll = requestAnimationFrame(step);
});
for (const type of ['drop', 'dragend'])
    document.addEventListener(type, () => cancelAnimationFrame(dragScroll));


// ─── Tooltips ───────────────────────────────────────────────────────────────
// Firefox doesn't show the usual hover tooltips in the toolbar panel, so buttons get their own: hold the mouse
// on one (or focus it with the keyboard) and what it does appears below it.

const $tip = h('div', { id: 'tip', role: 'tooltip', hidden: true });
document.body.append($tip);
let tipTimer = 0;
/** @type {HTMLElement?} */ let tipFor = null;

/** @param {HTMLElement} $el */
function showTip($el) {
    $tip.textContent = $el.dataset.tip;
    $tip.hidden = false;
    const box = $el.getBoundingClientRect();
    const tip = $tip.getBoundingClientRect();
    const left = Math.min(Math.max(4, box.left + box.width / 2 - tip.width / 2), innerWidth - tip.width - 4);
    const top = box.bottom + 6 + tip.height > innerHeight ? box.top - tip.height - 6 : box.bottom + 6;
    $tip.style.left = `${left}px`;
    $tip.style.top = `${top}px`;
}
function hideTip() {
    clearTimeout(tipTimer);
    tipFor = null;
    $tip.hidden = true;
}
/** @param {EventTarget} target @returns {HTMLElement?} */
const tipTarget = target => {
    const $el = /** @type {HTMLElement} */ (target).closest?.('button[data-tip], button[title]');
    if ($el?.title) { // Plain buttons with a title: use the same tooltip instead
        $el.dataset.tip = $el.title;
        $el.setAttribute('aria-label', $el.getAttribute('aria-label') ?? $el.title);
        $el.removeAttribute('title');
    }
    return $el?.dataset.tip ? $el : null;
};
document.addEventListener('mouseover', event => {
    const $el = tipTarget(event.target);
    if ($el === tipFor)
        return;
    hideTip();
    if (!$el)
        return;
    tipFor = $el;
    tipTimer = setTimeout(() => tipFor === $el && $el.isConnected && showTip($el), 450);
});
document.addEventListener('focusin', event => {
    const $el = tipTarget(event.target);
    hideTip();
    if ($el?.matches(':focus-visible')) {
        tipFor = $el;
        showTip($el);
    }
});
for (const type of ['mousedown', 'scroll', 'focusout', 'keydown'])
    document.addEventListener(type, hideTip, true);

// ─── Status and dialog ──────────────────────────────────────────────────────

let statusTimer = 0;

/**
 * A short message at the bottom, optionally with one button (such as Undo). It goes after a few seconds, but not while
 * the mouse is on it.
 * @param {string} text
 * @param {{ label: string, run: () => any }} [action]
 */
function showStatus(text, action) {
    const $status = $('status');
    $status.replaceChildren(h('span', { class: 'statusText', text }));
    if (action) {
        const $b = h('button', { type: 'button', class: 'statusAction', text: action.label });
        $b.addEventListener('click', () => {
            hideStatus();
            Promise.resolve(action.run()).catch(e => showStatus(e.message));
        });
        $status.append($b);
    }
    $status.hidden = false;
    $status.dataset.ms = String(action ? 8000 : 5000);
    clearTimeout(statusTimer);
    statusTimer = setTimeout(hideStatus, +$status.dataset.ms);
}
function hideStatus() {
    clearTimeout(statusTimer);
    $('status').hidden = true;
}
$('status').addEventListener('mouseenter', () => clearTimeout(statusTimer));
$('status').addEventListener('mouseleave', () => { statusTimer = setTimeout(hideStatus, 2500); });

/**
 * In-page dialog (window.confirm()/prompt() are not available in the sidebar).
 * @param {string} text
 * @param {string} okLabel
 * @param {{ input?: { value?: string, placeholder?: string }, danger?: boolean }} [options]
 * @returns {Promise<string?>} - The input's value (or '' without an input) if OK was chosen; null if cancelled
 */
function showDialog(text, okLabel, { input, danger = false } = {}) {
    const $dialog = $('dialog');
    const $input = /** @type {HTMLInputElement} */ ($('dialogInput'));
    const $ok = $('dialogOk');
    $('dialogText').textContent = text;
    $ok.textContent = okLabel;
    $ok.classList.toggle('danger', danger);
    $input.hidden = !input;
    $input.value = input?.value ?? '';
    $input.placeholder = input?.placeholder ?? '';
    $dialog.hidden = false;
    if (input) {
        $input.focus();
        $input.select();
    } else {
        $('dialogCancel').focus();
    }
    return new Promise(resolve => {
        const close = result => {
            $dialog.hidden = true;
            $ok.onclick = $('dialogCancel').onclick = $input.onkeydown = null;
            resolve(result);
        };
        $ok.onclick = () => close(input ? $input.value : '');
        $('dialogCancel').onclick = () => close(null);
        $input.onkeydown = event => {
            if (event.key === 'Enter') close($input.value);
            else if (event.key === 'Escape') close(null);
            event.stopPropagation();
        };
    });
}

/**
 * @param {string} text
 * @param {string} okLabel
 * @returns {Promise<boolean>}
 */
const confirmDialog = async (text, okLabel) => (await showDialog(text, okLabel, { danger: true })) !== null;

/**
 * @param {string} text
 * @param {string} okLabel
 * @param {{ value?: string, placeholder?: string }} [input]
 * @returns {Promise<string?>}
 */
const promptDialog = (text, okLabel, input = {}) => showDialog(text, okLabel, { input });


// ─── Menu ───────────────────────────────────────────────────────────────────

/**
 * Show a small menu next to a button (or at a point, for right-click).
 * @param {{ label: string, run: () => any, danger?: boolean }[]} items
 * @param {HTMLElement?} $anchor
 * @param {number} [x]
 * @param {number} [y]
 */
function openMenu(items, $anchor, x = 0, y = 0) {
    closeMenu();
    const $menu = h('div', { id: 'menu', role: 'menu' });
    items.forEach((item, i) => {
        if (item.danger && i && !items[i - 1].danger) // Keep destructive items apart
            $menu.append(h('div', { class: 'menuSep', role: 'separator' }));
        const $item = h('button', { type: 'button', role: 'menuitem', class: item.danger ? 'danger' : null, text: item.label });
        $item.addEventListener('click', event => {
            event.stopPropagation();
            closeMenu();
            Promise.resolve(item.run()).catch(e => showStatus(e.message));
        });
        $menu.append($item);
    });
    document.body.append($menu);
    if ($anchor) {
        const rect = $anchor.getBoundingClientRect();
        x = rect.right;
        y = rect.bottom + 2;
        $menu.style.left = `${Math.max(4, x - $menu.offsetWidth)}px`;
    } else {
        $menu.style.left = `${Math.max(4, Math.min(x, innerWidth - $menu.offsetWidth - 4))}px`;
    }
    $menu.style.top = `${Math.max(4, Math.min(y, innerHeight - $menu.offsetHeight - 4))}px`;
    $menu.querySelector('button')?.focus();
}

function closeMenu() {
    $('menu')?.remove();
}

document.addEventListener('mousedown', event => {
    if (!(/** @type {HTMLElement} */ (event.target).closest('#menu')))
        closeMenu();
}, true);
document.addEventListener('keydown', event => {
    const $menu = $('menu');
    if (!$menu)
        return;
    if (event.key === 'Escape') {
        closeMenu();
        event.stopImmediatePropagation();
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        const $items = [...$menu.querySelectorAll('button')];
        const i = $items.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? $items.length - 1 : (i + (event.key === 'ArrowDown' ? 1 : -1) + $items.length) % $items.length;
        $items[next].focus();
        event.preventDefault();
    }
}, true);
addEventListener('blur', closeMenu);
$pane.addEventListener('scroll', closeMenu);


// ─── Saved view settings (per viewer convenience) ───────────────────────────

/** @returns {SortMode} */
function readSort() {
    const value = localStorage.getItem(SORT_KEY);
    return SORT_MODES.includes(value) ? /** @type {SortMode} */ (value) : 'custom';
}
function saveSort() {
    try {
        localStorage.setItem(SORT_KEY, state.sort);
    } catch {}
}

/** @returns {string[]} */
function readOrder() {
    try {
        const order = JSON.parse(localStorage.getItem(ORDER_KEY));
        return Array.isArray(order) ? order.filter(key => typeof key === 'string') : [];
    } catch {
        return [];
    }
}
function saveOrder() {
    try {
        localStorage.setItem(ORDER_KEY, JSON.stringify(state.order.slice(0, 1000)));
    } catch {}
}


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

state.allowPrivate = await browser.extension.isAllowedIncognitoAccess().catch(() => false);
$('newPrivate').hidden = !state.allowPrivate;
await load();
if (!state.expanded.size && !IS_PANEL)
    state.expanded.add(`w:${state.currentWindowId}`); // First run: show this window's tabs
render();
if (IS_PANEL) {
    state.expanded.delete(`w:${state.currentWindowId}`); // The strip on top covers this window; its tabs open with a click
    render();
    $search.focus();
} else {
    document.querySelector('#main .ghead.current')?.scrollIntoView({ block: 'nearest' });
}
