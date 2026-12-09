/*
Mirror module - Keep every named window saved as a bookmark folder, automatically and continuously.

Bookmark layout (per-device, see SPEC.md D4):
    Other Bookmarks / Live Sessions / <device name> / <window name> {"lsid":"..."} / <tab bookmarks>

- Each named window has a stable id (`lsid`) stored with `sessions.setWindowValue()`. Firefox restores it together with the
  window's name, so a restored window reconnects to its folder (R4). The folder title carries the same id as an annotation.
- Each device only ever writes inside its own device folder, so two devices never overwrite each other.
- Writes are debounced per window and only change what differs (to keep Firefox Sync traffic low).
- Never mirrored: unnamed windows, private windows, non-normal windows.
*/

import * as Name from '../name.js';
import * as Storage from '../storage.js';
import * as StashProp from './stash.prop.js';
import { deplaceholderize } from './action.auto.js';

/** @import { WindowId, BNodeId, BNode, Tab, Window } from '../types.js' */

export const ROOT_PARENT_ID = 'unfiled_____'; // "Other Bookmarks"
export const ROOT_TITLE = 'Live Sessions';
const LSID_KEY = 'lsId';

const DEBOUNCE_MS = 1000;
const SETTLE_QUIET_MS = 3000; // Startup: wait for this long without new windows/tabs appearing...
const SETTLE_MAX_MS = 30000; // ...but no longer than this

/** New-tab-like pages that are not worth saving. */
const SKIPPED_URLS = new Set(['about:blank', 'about:newtab', 'about:home', 'about:privatebrowsing']);

let settled = false;
let lastStartupActivity = Date.now();

/** Open windows known to be mirrored. @type {Map<WindowId, { lsid: string, name: string }>} */
const mirroredWindows = new Map();
/** Windows whose tabs are being removed because the window is closing. @type {Set<WindowId>} */
const closingWindows = new Set();
/** @type {Map<WindowId, number>} */ const timers = new Map();
/** @type {Map<WindowId, Promise<void>>} */ const running = new Map();
/** @type {Set<WindowId>} */ const rerun = new Set();

/** @type {Promise<BNodeId>?} */ let deviceFolderIdPromise = null;


// ─── Startup ────────────────────────────────────────────────────────────────

export function init() {
    addListeners();
    waitUntilSettled().then(onSettled);
}

/**
 * Resolve once session restore looks finished: no new windows/tabs for SETTLE_QUIET_MS, or SETTLE_MAX_MS has passed.
 * Until then nothing is written, so a half-restored window can never overwrite its saved folder (SPEC trap 2).
 * @returns {Promise<void>}
 */
function waitUntilSettled() {
    const start = Date.now();
    return new Promise(resolve => {
        const check = () => {
            const now = Date.now();
            if (now - lastStartupActivity >= SETTLE_QUIET_MS || now - start >= SETTLE_MAX_MS)
                resolve();
            else
                setTimeout(check, 500);
        };
        setTimeout(check, SETTLE_QUIET_MS);
    });
}

async function onSettled() {
    settled = true;
    console.info('Mirror: startup settled, mirroring named windows');
    // Oldest windows first, so if two windows claim the same lsid, the newer one gets a fresh lsid
    const windows = (await browser.windows.getAll()).sort((a, b) => a.id - b.id);
    for (const window of windows) {
        if (!isMirrorable(window))
            continue;
        const name = await Name.load(window.id);
        if (name) {
            await ensureLsid(window.id, name);
            schedule(window.id, 0);
        }
    }
}


// ─── Event wiring ───────────────────────────────────────────────────────────

const TAB_CHANGE_KEYS = ['url', 'title', 'pinned', 'mutedInfo', 'groupId'];

function addListeners() {
    browser.windows.onCreated.addListener(() => { lastStartupActivity = Date.now(); });
    browser.windows.onRemoved.addListener(onWindowRemoved);

    browser.tabs.onCreated.addListener(tab => {
        lastStartupActivity = Date.now();
        schedule(tab.windowId);
    });
    browser.tabs.onRemoved.addListener((_tabId, { windowId, isWindowClosing }) => {
        if (isWindowClosing) {
            // Freeze the folder: a closing window must not empty its folder (SPEC trap 1)
            if (!closingWindows.has(windowId)) {
                closingWindows.add(windowId);
                cancel(windowId);
                // If the window turns out not to close after all (e.g. a page cancelled it), resume mirroring
                setTimeout(async () => {
                    if (closingWindows.has(windowId) && await browser.windows.get(windowId).catch(() => null)) {
                        closingWindows.delete(windowId);
                        schedule(windowId);
                    }
                }, 10000);
            }
            return;
        }
        schedule(windowId);
    });
    browser.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
        if (TAB_CHANGE_KEYS.some(key => key in changeInfo))
            schedule(tab.windowId);
    });
    browser.tabs.onMoved.addListener((_tabId, { windowId }) => schedule(windowId));
    browser.tabs.onAttached.addListener((_tabId, { newWindowId }) => schedule(newWindowId));
    browser.tabs.onDetached.addListener((_tabId, { oldWindowId }) => schedule(oldWindowId));

    if (browser.tabGroups) {
        const onGroupChanged = group => schedule(group.windowId);
        browser.tabGroups.onCreated?.addListener(onGroupChanged);
        browser.tabGroups.onUpdated?.addListener(onGroupChanged);
        browser.tabGroups.onRemoved?.addListener(onGroupChanged);
    }

    browser.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && 'mirror_device_name' in changes)
            renameDeviceFolder(changes.mirror_device_name.newValue);
    });
}

/**
 * @param {WindowId} windowId
 */
function onWindowRemoved(windowId) {
    cancel(windowId);
    mirroredWindows.delete(windowId);
    closingWindows.delete(windowId);
}

/**
 * Called whenever window names are set or changed (via `completeUpdate()`).
 * @param {Iterable<[WindowId, string]>} nameMap
 */
export async function onNamesUpdated(nameMap) {
    if (!settled)
        return; // onSettled() will look at all windows
    for (const [windowId, name] of nameMap) {
        const known = mirroredWindows.get(windowId);
        if (known ? known.name === name : !name)
            continue; // Unchanged (e.g. a periodic refresh of all names), or an unnamed window that was never mirrored
        await onNameChanged(windowId, name).catch(e => console.error('Mirror: name change failed', e));
    }
}

/**
 * @param {WindowId} windowId
 * @param {string} name
 */
async function onNameChanged(windowId, name) {
    const window = await browser.windows.get(windowId).catch(() => null);
    if (!isMirrorable(window))
        return;
    if (name) {
        await ensureLsid(windowId, name);
        schedule(windowId, 0); // Creates or renames the folder
        return;
    }
    // Name removed: delete the window's folder (SPEC D2) and forget its lsid
    const lsid = await browser.sessions.getWindowValue(windowId, LSID_KEY);
    cancel(windowId);
    mirroredWindows.delete(windowId);
    if (!lsid)
        return;
    await browser.sessions.removeWindowValue(windowId, LSID_KEY);
    const folder = await findWindowFolder(lsid);
    if (folder) {
        await browser.bookmarks.removeTree(folder.id);
        console.info(`Mirror: window ${windowId} unnamed, deleted folder ${folder.id}`);
    }
}


// ─── Scheduling ─────────────────────────────────────────────────────────────

/**
 * Debounce a sync of the window.
 * @param {WindowId} windowId
 * @param {number} [delay]
 */
function schedule(windowId, delay = DEBOUNCE_MS) {
    if (!settled || !(windowId > 0) || closingWindows.has(windowId))
        return;
    cancel(windowId);
    timers.set(windowId, setTimeout(() => {
        timers.delete(windowId);
        runSync(windowId);
    }, delay));
}

/**
 * @param {WindowId} windowId
 */
function cancel(windowId) {
    clearTimeout(timers.get(windowId));
    timers.delete(windowId);
}

/**
 * Run syncs for the same window one at a time; if asked again while running, run once more afterwards.
 * @param {WindowId} windowId
 */
function runSync(windowId) {
    if (running.has(windowId)) {
        rerun.add(windowId);
        return;
    }
    const promise = syncWindow(windowId)
        .catch(e => {
            console.error(`Mirror: sync of window ${windowId} failed`, e);
            deviceFolderIdPromise = null; // In case a folder was deleted by hand; look it up again next time
        })
        .finally(() => {
            running.delete(windowId);
            if (rerun.delete(windowId))
                runSync(windowId);
        });
    running.set(windowId, promise);
}


// ─── Syncing a window ───────────────────────────────────────────────────────

/**
 * @param {Window?} window
 * @returns {boolean}
 */
const isMirrorable = window => !!window && !window.incognito && window.type === 'normal';

/**
 * Write a window's current tabs into its folder.
 * @param {WindowId} windowId
 */
async function syncWindow(windowId) {
    if (closingWindows.has(windowId))
        return;
    const window = await browser.windows.get(windowId, { populate: true }).catch(() => null);
    if (!isMirrorable(window))
        return;
    const name = await Name.load(windowId);
    if (!name)
        return;
    const lsid = await ensureLsid(windowId, name);
    const folder = await ensureWindowFolder(lsid, name);
    if (closingWindows.has(windowId))
        return; // Started closing while we were busy
    await writeTabs(window.tabs, folder.id, windowId);
}

/**
 * Get the window's lsid, creating one if needed. A window gets a new lsid if another open window already has the same one
 * (e.g. a window was reopened twice), so two windows never share one folder (SPEC trap 4).
 * @param {WindowId} windowId
 * @param {string} name
 * @returns {Promise<string>}
 */
async function ensureLsid(windowId, name) {
    let lsid = await browser.sessions.getWindowValue(windowId, LSID_KEY);
    const isTaken = lsid && [...mirroredWindows].some(([id, info]) => id !== windowId && info.lsid === lsid);
    if (!lsid || isTaken) {
        lsid = newLsid();
        await browser.sessions.setWindowValue(windowId, LSID_KEY, lsid);
    }
    mirroredWindows.set(windowId, { lsid, name });
    return lsid;
}

/** @returns {string} */
const newLsid = () => crypto.randomUUID().replaceAll('-', '').slice(0, 10);

/**
 * @param {string} name
 * @param {string} lsid
 * @returns {string}
 */
export const folderTitle = (name, lsid) => `${name} ${JSON.stringify({ lsid })}`;

/**
 * @param {string} title
 * @returns {[name: string, lsid: string?]}
 */
export function parseFolderTitle(title) {
    const [name, parsed] = StashProp.parseTitleJSON(title);
    return [name, typeof parsed?.lsid === 'string' ? parsed.lsid : null];
}

/**
 * Find the window's folder inside this device's folder, or create it. Keeps the folder title in step with the window name.
 * @param {string} lsid
 * @param {string} name
 * @returns {Promise<BNode>}
 */
async function ensureWindowFolder(lsid, name) {
    const title = folderTitle(name, lsid);
    const folder = await findWindowFolder(lsid);
    if (folder) {
        if (folder.title !== title)
            await browser.bookmarks.update(folder.id, { title });
        return folder;
    }
    const parentId = await getDeviceFolderId();
    return browser.bookmarks.create({ parentId, title });
}

/**
 * @param {string} lsid
 * @returns {Promise<BNode?>}
 */
async function findWindowFolder(lsid) {
    const parentId = await getDeviceFolderId();
    const children = await browser.bookmarks.getChildren(parentId);
    return children.find(node => node.type === 'folder' && parseFolderTitle(node.title)[1] === lsid) ?? null;
}

/**
 * Make the folder's bookmarks match the tabs, changing as little as possible.
 * Only ever touches children of `folderId`, which is always inside this device's folder (SPEC trap 5).
 * @param {Tab[]} tabs
 * @param {BNodeId} folderId
 * @param {WindowId} windowId
 */
async function writeTabs(tabs, folderId, windowId) {
    tabs = tabs.filter(tab => !SKIPPED_URLS.has(deplaceholderize(tab.url)));
    await StashProp.Tab.prepare(tabs);
    const wanted = tabs.map(tab => {
        // Opener (parent) ids are random on each run; leave them out so titles don't change on every sync
        delete tab.stashId;
        delete tab.stashParentId;
        const url = deplaceholderize(tab.url);
        return { url, title: StashProp.Tab.stringify(tab, folderId) || url };
    });

    /** @type {BNode[]} */
    const current = await browser.bookmarks.getChildren(folderId);
    let position = 0;
    for (const { url, title } of wanted) {
        if (closingWindows.has(windowId))
            return;
        const key = normalizeUrl(url);
        const node = current[position];
        if (node?.url && normalizeUrl(node.url) === key) {
            if (node.title !== title)
                await browser.bookmarks.update(node.id, { title });
            position++;
            continue;
        }
        const laterIndex = current.findIndex((n, i) => i > position && n.url && normalizeUrl(n.url) === key);
        if (laterIndex !== -1) {
            const [moved] = current.splice(laterIndex, 1);
            await browser.bookmarks.move(moved.id, { parentId: folderId, index: position });
            if (moved.title !== title)
                await browser.bookmarks.update(moved.id, { title });
            current.splice(position, 0, moved);
            position++;
            continue;
        }
        try {
            const created = await browser.bookmarks.create({ parentId: folderId, index: position, url, title });
            current.splice(position, 0, created);
            position++;
        } catch (e) {
            console.warn(`Mirror: cannot bookmark ${url}`, e); // e.g. URLs Firefox won't bookmark
        }
    }

    if (closingWindows.has(windowId))
        return;
    for (const node of current.slice(position)) {
        if (node.parentId !== folderId)
            continue;
        await (node.type === 'folder' ? browser.bookmarks.removeTree(node.id) : browser.bookmarks.remove(node.id));
    }
}

/**
 * @param {string} url
 * @returns {string}
 */
function normalizeUrl(url) {
    try {
        return new URL(url).href;
    } catch {
        return url;
    }
}


// ─── Root and device folders ────────────────────────────────────────────────

/**
 * @returns {Promise<BNodeId>}
 */
function getDeviceFolderId() {
    deviceFolderIdPromise ??= findOrCreateDeviceFolder().catch(e => {
        deviceFolderIdPromise = null;
        throw e;
    });
    return deviceFolderIdPromise;
}

/**
 * @returns {Promise<BNodeId>}
 */
async function findOrCreateDeviceFolder() {
    const rootId = await findOrCreateRootFolder();
    const { _mirror_device_folder_id } = await Storage.getDict(['_mirror_device_folder_id']);
    const existing = _mirror_device_folder_id && await getNode(_mirror_device_folder_id);
    if (existing?.parentId === rootId && existing.type === 'folder')
        return existing.id;
    const title = await getDeviceName();
    const folder = await browser.bookmarks.create({ parentId: rootId, title });
    await Storage.set({ _mirror_device_folder_id: folder.id });
    return folder.id;
}

/**
 * @returns {Promise<BNodeId>}
 */
async function findOrCreateRootFolder() {
    const { _mirror_root_id } = await Storage.getDict(['_mirror_root_id']);
    const existing = _mirror_root_id && await getNode(_mirror_root_id);
    if (existing?.type === 'folder')
        return existing.id;
    const children = await browser.bookmarks.getChildren(ROOT_PARENT_ID);
    const root = children.find(node => node.type === 'folder' && node.title === ROOT_TITLE)
        ?? await browser.bookmarks.create({ parentId: ROOT_PARENT_ID, title: ROOT_TITLE });
    await Storage.set({ _mirror_root_id: root.id });
    return root.id;
}

/**
 * Device name from settings; on first run, make one up like "Windows (3f9a)" and save it.
 * @returns {Promise<string>}
 */
export async function getDeviceName() {
    const { mirror_device_name } = await Storage.getDict(['mirror_device_name']);
    if (`${mirror_device_name}`.trim())
        return `${mirror_device_name}`.trim(); // Settings page may store a number-like name as a number
    const { os } = await browser.runtime.getPlatformInfo();
    const osLabel = { win: 'Windows', mac: 'Mac', linux: 'Linux' }[os] ?? 'Computer';
    const name = `${osLabel} (${crypto.randomUUID().slice(0, 4)})`;
    await Storage.set({ mirror_device_name: name });
    return name;
}

/**
 * @param {string} name
 */
async function renameDeviceFolder(name) {
    name = `${name ?? ''}`.trim();
    if (!name || !settled)
        return;
    await browser.storage.session.set({ mirror_device_name: name });
    const folderId = await getDeviceFolderId();
    await browser.bookmarks.update(folderId, { title: name });
}

/**
 * @param {BNodeId} id
 * @returns {Promise<BNode?>}
 */
const getNode = id => browser.bookmarks.get(id).then(nodes => nodes[0], () => null);
