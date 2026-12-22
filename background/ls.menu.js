// Right-click menu for tabs, pages and links: "Live Sessions ▸"
// Move tabs to another window (open or saved), open links in a window, and act on the current window
// (name, stash, duplicate, tidy), reopen saved windows, open the toolbar panel, the sidebar or the full page.

import * as Action from './action.js';
import * as Mirror from './mirror.js';
import * as Winfo from './winfo.js';
import completeUpdate from './update.js';

import { BRING, modify } from '../modifier.js';
import * as Name from '../name.js';
import { snoozePresets, formatWhen } from '../sessions.js';

/** @import { WindowId, BNodeId, BNode, Tab } from '../types.js' */

const PARENT = 'ls';
const CONTEXTS = ['tab', 'page', 'link'];
const TAB_CONTEXTS = ['tab', 'page'];
const PRIVATE_ICON = { 16: 'icons/private-circle.svg' };

/** Ids of submenu items created on the fly, removed again before the next showing */
const dynamicIds = new Set();
let showingId = 0;

export function init() {
    const create = props => browser.menus.create({ parentId: PARENT, ...props });
    browser.menus.create({ id: PARENT, contexts: CONTEXTS, title: '&Live Sessions', icons: { 16: 'icons/live-sessions.svg' } });

    create({ id: 'ls-move', contexts: TAB_CONTEXTS, title: '&Move tab to' });
    create({ id: 'ls-bring', contexts: TAB_CONTEXTS, title: 'Move tab and &go to' });
    create({ id: 'ls-link', contexts: ['link'], title: 'Open &link in' });
    create({ id: 'ls-sep1', contexts: CONTEXTS, type: 'separator' });

    create({ id: 'ls-name', contexts: TAB_CONTEXTS, title: '&Name this window…' });
    create({ id: 'ls-stash', contexts: TAB_CONTEXTS, title: '&Stash this window' });
    create({ id: 'ls-snooze', contexts: TAB_CONTEXTS, title: 'Stash un&til' });
    create({ id: 'ls-dup', contexts: TAB_CONTEXTS, title: '&Duplicate this window' });
    create({ id: 'ls-dupNamed', contexts: TAB_CONTEXTS, title: 'Duplicate as a &saved window…' });
    create({ id: 'ls-dedupe', contexts: TAB_CONTEXTS, title: 'Close d&uplicate tabs' });
    create({ id: 'ls-merge', contexts: TAB_CONTEXTS, title: 'Mer&ge this window into' });
    create({ id: 'ls-sep2', contexts: CONTEXTS, type: 'separator' });

    create({ id: 'ls-open', contexts: CONTEXTS, title: '&Open saved window' });
    create({ id: 'ls-sep3', contexts: CONTEXTS, type: 'separator' });
    create({ id: 'ls-panel', contexts: CONTEXTS, title: 'Open toolbar &panel' });
    create({ id: 'ls-sidebar', contexts: CONTEXTS, title: 'Open side&bar' });
    create({ id: 'ls-page', contexts: CONTEXTS, title: 'Open &full page' });

    // Placeholders so the submenus exist (and don't resize) before their first population
    for (const parentId of ['ls-move', 'ls-bring', 'ls-link', 'ls-open', 'ls-merge', 'ls-snooze'])
        addDynamic({ parentId, id: `${parentId}:-`, title: '…', enabled: false });
}

/**
 * @param {Object} props
 */
function addDynamic(props) {
    browser.menus.create(props);
    dynamicIds.add(props.id);
}

/**
 * Event handler: fill the submenus for the window and tab that were right-clicked.
 * @listens browser.menus.onShown
 * @param {{ contexts: string[], menuIds: (string | number)[] }} info
 * @param {Tab} [tab]
 * @returns {Promise<boolean>}
 */
export async function handleShow(info, tab) {
    if (!info.menuIds?.includes(PARENT))
        return false;
    const thisShowing = ++showingId;
    const [targets, others, saved, windowName, sidebarOpen] = await Promise.all([
        tab ? targetTabs(tab) : [],
        otherWindows(tab),
        savedWindows(),
        tab ? Name.load(tab.windowId) : '',
        tab ? browser.sidebarAction.isOpen({ windowId: tab.windowId }).catch(() => false) : false,
    ]);
    if (thisShowing !== showingId)
        return true; // Menu was closed or reopened meanwhile

    for (const id of dynamicIds)
        browser.menus.remove(id).catch(() => {});
    dynamicIds.clear();

    const incognito = !!tab?.incognito;
    const count = targets.length;
    browser.menus.update('ls-move', { title: count > 1 ? `&Move ${count} tabs to` : '&Move tab to' });
    browser.menus.update('ls-bring', { title: count > 1 ? `Move ${count} tabs and &go to` : 'Move tab and &go to' });
    browser.menus.update('ls-name', { title: windowName ? `&Rename "${windowName}"…` : '&Name this window…' });
    browser.menus.update('ls-sidebar', { title: sidebarOpen ? 'Close side&bar' : 'Open side&bar' });
    browser.menus.update('ls-stash', { enabled: !incognito });
    browser.menus.update('ls-snooze', { enabled: !incognito });

    // Stash until: it comes back by itself then
    for (const preset of snoozePresets())
        addDynamic({ parentId: 'ls-snooze', id: `ls-snooze:t:${preset.time}`, title: `${preset.label} (${formatWhen(preset.time)})` });
    addDynamic({ parentId: 'ls-snooze', id: 'ls-snooze:sep', type: 'separator' });
    addDynamic({ parentId: 'ls-snooze', id: 'ls-snooze:more', title: 'Pick a date, add a note… (sidebar)' });
    browser.menus.update('ls-dupNamed', { enabled: !incognito });

    // Move tab to / Open link in: open windows, then saved windows, then new windows
    for (const [parentId, verb] of [['ls-move', 'move'], ['ls-bring', 'bring'], ['ls-link', 'link']]) {
        for (const { id, title, isPrivate } of others)
            addDynamic({ parentId, id: `${parentId}:w:${id}`, title, ...(isPrivate ? { icons: PRIVATE_ICON } : {}) });
        if (!incognito && saved.length) {
            addDynamic({ parentId, id: `${parentId}:sep`, type: 'separator' });
            for (const { folder, name } of saved)
                addDynamic({ parentId, id: `${parentId}:f:${folder.id}`, title: `${name} (saved, closed)` });
        }
        if (others.length || (!incognito && saved.length))
            addDynamic({ parentId, id: `${parentId}:sep2`, type: 'separator' });
        addDynamic({ parentId, id: `${parentId}:new`, title: '&New window' });
        if (!incognito)
            addDynamic({ parentId, id: `${parentId}:newNamed`, title: 'New &saved window…' });
        if (verb === 'move' && others.length)
            addDynamic({ parentId, id: `${parentId}:hint`, title: 'Tip: hold Shift to go with the tab', enabled: false });
        if (verb === 'bring' && !incognito && saved.length)
            addDynamic({ parentId, id: `${parentId}:hint`, title: 'A closed window reopens with the tab in it', enabled: false });
    }

    // Merge this window into another (open, or saved on this computer)
    for (const { id, title, isPrivate } of others)
        addDynamic({ parentId: 'ls-merge', id: `ls-merge:w:${id}`, title, ...(isPrivate ? { icons: PRIVATE_ICON } : {}) });
    if (!incognito && saved.length) {
        if (others.length)
            addDynamic({ parentId: 'ls-merge', id: 'ls-merge:sep', type: 'separator' });
        for (const { folder, name } of saved)
            addDynamic({ parentId: 'ls-merge', id: `ls-merge:f:${folder.id}`, title: `${name} (saved, closed)` });
    }
    if (!others.length && (incognito || !saved.length))
        addDynamic({ parentId: 'ls-merge', id: 'ls-merge:none', title: 'No other windows', enabled: false });

    // Open saved window
    if (saved.length) {
        for (const { folder, name, stashed } of saved)
            addDynamic({ parentId: 'ls-open', id: `ls-open:f:${folder.id}`, title: stashed ? `${name} (stashed)` : name });
    } else {
        addDynamic({ parentId: 'ls-open', id: 'ls-open:none', title: 'No closed saved windows', enabled: false });
    }
    addDynamic({ parentId: 'ls-open', id: 'ls-open:sep', type: 'separator' });
    addDynamic({ parentId: 'ls-open', id: 'ls-open:all', title: 'See all in the sidebar' });

    browser.menus.refresh();
    return true;
}

/**
 * The tab that was right-clicked, or all selected tabs if it's one of them.
 * @param {Tab} tab
 * @returns {Promise<Tab[]>}
 */
async function targetTabs(tab) {
    if (!tab.highlighted)
        return [tab];
    return browser.tabs.query({ windowId: tab.windowId, highlighted: true });
}

/**
 * Other open windows that tabs can move to, most recently used first. Private and non-private windows can't swap tabs
 * directly, but Winger's send reopens them, so both are listed.
 * @param {Tab} [tab]
 * @returns {Promise<{ id: WindowId, title: string, isPrivate: boolean }[]>}
 */
async function otherWindows(tab) {
    const winfos = await Winfo.getAll(['givenName', 'incognito', 'lastFocused', 'minimized', 'titleSansName', 'type']);
    return winfos
        .filter(winfo => winfo.id !== tab?.windowId && (winfo.type ?? 'normal') === 'normal')
        .sort((a, b) => (a.minimized - b.minimized) || (b.lastFocused - a.lastFocused))
        .map(({ id, givenName, titleSansName, incognito }) => ({ id, title: givenName || titleSansName || '(unnamed window)', isPrivate: !!incognito }));
}

/**
 * This device's saved windows that are closed (including stashed), by name.
 * @returns {Promise<{ folder: BNode, name: string, stashed: boolean }[]>}
 */
async function savedWindows() {
    const { deviceFolderId } = await Mirror.getFolderIds().catch(() => ({}));
    if (!deviceFolderId)
        return [];
    const openLsids = await Mirror.getOpenLsidSet();
    const list = [];
    for (const folder of await browser.bookmarks.getChildren(deviceFolderId)) {
        if (folder.type !== 'folder')
            continue;
        const [name, lsid, stashed] = Mirror.parseFolderTitle(folder.title);
        if (lsid && !openLsids.has(lsid))
            list.push({ folder, name: name || '(unnamed)', stashed });
    }
    return list.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Event handler: reset per-showing state.
 * @listens browser.menus.onHidden
 */
export function handleHide() {
    showingId++;
}

/**
 * Event handler.
 * @listens browser.menus.onClicked
 * @param {{ menuItemId: string | number, modifiers: string[], linkUrl?: string, linkText?: string }} info
 * @param {Tab} [tab]
 * @returns {Promise<boolean>}
 */
export async function handleClick(info, tab) {
    const id = `${info.menuItemId}`;
    if (!id.startsWith('ls'))
        return false;
    const windowId = tab?.windowId;
    const [base, kind, target] = id.split(':');

    switch (base) {
        case 'ls-sidebar':
            browser.sidebarAction.toggle().catch(() => {}); // Must be called straight from the click
            return true;
        case 'ls-panel':
            browser.browserAction.openPopup().catch(() => {}); // Like the sidebar, only straight from the click
            return true;
        case 'ls-page':
            Action.openManager();
            return true;
        case 'ls-name':
            openPrompt({ action: 'name', windowId, value: await Name.load(windowId) });
            return true;
        case 'ls-stash':
            if (await Name.load(windowId))
                Mirror.stash(windowId).catch(e => console.warn('Menu: cannot stash', e));
            else
                openPrompt({ action: 'stash', windowId });
            return true;
        case 'ls-snooze': {
            if (kind === 'more') {
                browser.sidebarAction.open().catch(() => {});
                return true;
            }
            const until = +target;
            if (!(until > Date.now()))
                return true;
            if (await Name.load(windowId))
                Mirror.stash(windowId, { until }).catch(e => console.warn('Menu: cannot stash', e));
            else
                openPrompt({ action: 'stash', windowId, until });
            return true;
        }
        case 'ls-dup':
            Mirror.openCopy({ windowId });
            return true;
        case 'ls-dupNamed':
            openPrompt({ action: 'duplicate', windowId, value: await Name.load(windowId) });
            return true;
        case 'ls-dedupe':
            Mirror.removeDuplicates({ windowId });
            return true;
        case 'ls-open':
            if (kind === 'f')
                Mirror.reopen([target]);
            else if (kind === 'all')
                browser.sidebarAction.open().catch(() => {});
            return true;
        case 'ls-merge':
            if (kind === 'w' || kind === 'f')
                Mirror.mergeWindows([{ windowId }], kind === 'w' ? { windowId: +target } : { folderId: target })
                    .catch(e => console.warn('Menu: cannot merge', e));
            return true;
        case 'ls-move':
        case 'ls-link':
            return handleSend(base === 'ls-link', kind, target, info, tab);
        case 'ls-bring':
            return handleSend(false, kind, target, { ...info, modifiers: [...new Set([...info.modifiers, BRING])] }, tab);
    }
    return false;
}

/**
 * @param {boolean} isLink
 * @param {string} kind - 'w' (open window), 'f' (saved folder), 'new' or 'newNamed'
 * @param {string} target
 * @param {{ modifiers: string[], linkUrl?: string, linkText?: string }} info
 * @param {Tab} [tab]
 * @returns {Promise<boolean>}
 */
async function handleSend(isLink, kind, target, info, tab) {
    const tabs = isLink ? [] : await targetTabs(tab);
    const link = isLink ? { url: info.linkUrl, title: info.linkText || info.linkUrl } : null;
    switch (kind) {
        case 'w': {
            const windowId = +target;
            if (link) {
                await browser.tabs.create({ windowId, url: link.url });
                if (info.modifiers.includes(BRING))
                    Action.switchWindow({ windowId });
            } else {
                Action.execute({ action: modify('send', info.modifiers), tabs, windowId });
            }
            return true;
        }
        case 'f':
            await Mirror.saveToFolder(target, link ? { links: [link] } : { tabIds: tabs.map(t => t.id) });
            if (info.modifiers.includes(BRING))
                await Mirror.reopen([target]); // Go with it: the saved window opens, with the tab in it
            return true;
        case 'new':
            if (link) {
                await browser.windows.create({ url: link.url, incognito: tab?.incognito });
            } else {
                const window = await browser.windows.create({ tabId: tabs[0].id });
                if (tabs.length > 1)
                    await browser.tabs.move(tabs.slice(1).map(t => t.id), { windowId: window.id, index: -1 });
            }
            return true;
        case 'newNamed':
            openPrompt({ action: 'newNamed', windowId: tab?.windowId, tabIds: tabs.map(t => t.id), url: link?.url });
            return true;
    }
    return false;
}

// ─── Name prompt ────────────────────────────────────────────────────────────

/**
 * @typedef PromptRequest
 * @property {'name' | 'stash' | 'duplicate' | 'newNamed'} action
 * @property {WindowId} [windowId]
 * @property {number[]} [tabIds]
 * @property {string} [url]
 * @property {string} [value]
 * @property {number} [until] - Stash: snooze until this time
 */

/**
 * Ask for a window name in a small window (menus can't show text fields), then finish in `finishPrompt()`.
 * @param {PromptRequest} request
 */
export function openPrompt(request) {
    const params = new URLSearchParams({ request: JSON.stringify(request) });
    browser.windows.create({ type: 'popup', url: browser.runtime.getURL(`page/prompt.html?${params}`), width: 440, height: 200 });
}

/**
 * Carry out the action the name was asked for.
 * @param {PromptRequest} request
 * @param {string} name
 */
export async function finishPrompt({ action, windowId, tabIds = [], url, until }, name) {
    name = Name.validify(name ?? '');
    if (!name && action !== 'name')
        return;
    switch (action) {
        case 'name':
            return setName(windowId, name);
        case 'stash':
            await setName(windowId, name);
            return Mirror.stash(windowId, { until });
        case 'duplicate':
            return Mirror.openCopy({ windowId }, name);
        case 'newNamed': {
            const window = url
                ? await browser.windows.create({ url })
                : tabIds.length ? await browser.windows.create({ tabId: tabIds[0] }) : await browser.windows.create({});
            if (tabIds.length > 1)
                await browser.tabs.move(tabIds.slice(1), { windowId: window.id, index: -1 });
            return setName(window.id, name);
        }
    }
}

/**
 * Name (or unname, with '') a window, keeping names unique.
 * @param {WindowId} windowId
 * @param {string} name
 */
export async function setName(windowId, name) {
    if (name) {
        const winfos = (await Winfo.getAll(['givenName'])).filter(winfo => winfo.id !== windowId);
        name = (new Name.NameMap()).populate(winfos).uniquify(name);
    }
    await Name.save(windowId, name);
    completeUpdate([[windowId, name]], 'user');
}
