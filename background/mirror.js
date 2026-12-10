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
import * as Action from './action.js';
import completeUpdate from './update.js';
import * as History from './history.js';
import { folderTitle, parseFolderTitle, clampDays } from '../sessions.js';
export { folderTitle, parseFolderTitle };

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
/** Windows being filled with tabs by reopen(); not mirrored until done. @type {Set<WindowId>} */
const reopening = new Set();
/**
 * Latest tabs of each unnamed window, so it can be kept under "Closed" when it closes.
 * @type {Map<WindowId, { title: string, url: string }[]>}
 */
const unnamedSnapshots = new Map();
/** Windows that Live Sessions itself closes (stash, merge): not "closed" by the user. @type {Set<WindowId>} */
const ownRemovals = new Set();
const UNNAMED_SAVE_DELAY_MS = 2000; // If Firefox is quitting, this never runs: session restore brings the window back instead
const EXPIRE_ALARM = 'ls:expire';
const SNOOZE_ALARM = 'ls:snooze:';

/** @type {Promise<BNodeId>?} */ let deviceFolderIdPromise = null;


// ─── Startup ────────────────────────────────────────────────────────────────

export function init() {
    addListeners();
    waitUntilSettled().then(onSettled);
    browser.alarms?.onAlarm.addListener(onAlarm);
    browser.notifications?.onClicked.addListener(onNotificationClicked);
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
    await findOwnOldFolder().catch(e => console.warn('Mirror: cannot look for this computer’s old folder', e));
    // Oldest windows first, so if two windows claim the same lsid, the newer one gets a fresh lsid
    const windows = (await browser.windows.getAll()).sort((a, b) => a.id - b.id);
    for (const window of windows) {
        if (!isMirrorable(window))
            continue;
        const name = await Name.load(window.id);
        if (name)
            await ensureLsid(window.id, name);
        schedule(window.id, 0); // Unnamed windows too: their tabs are remembered (not saved) in case they close
    }
    await mergeSameNameDevices().catch(e => console.warn('Mirror: cannot merge an older folder of this computer', e));
    await migrateUnnamedFolders().catch(e => console.warn('Mirror: cannot move unnamed folders', e));
    await dropRestoredUnnamed().catch(e => console.warn('Mirror: cannot check restored windows', e));
    await expireClosed().catch(e => console.warn('Mirror: cannot expire closed windows', e));
    await scheduleSnoozes().catch(e => console.warn('Mirror: cannot schedule snoozes', e));
    browser.alarms?.create(EXPIRE_ALARM, { periodInMinutes: 360 });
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
    const lsid = mirroredWindows.get(windowId)?.lsid;
    const snapshot = unnamedSnapshots.get(windowId);
    mirroredWindows.delete(windowId);
    closingWindows.delete(windowId);
    unnamedSnapshots.delete(windowId);
    if (ownRemovals.delete(windowId) || !settled)
        return;
    if (lsid)
        setTimeout(() => stashClosed(lsid).catch(e => console.warn('Mirror: cannot stash closed window', e)), UNNAMED_SAVE_DELAY_MS);
    else if (snapshot?.length)
        setTimeout(() => saveClosedUnnamed(snapshot).catch(e => console.warn('Mirror: cannot keep closed window', e)), UNNAMED_SAVE_DELAY_MS);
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
    if (!settled || !(windowId > 0) || closingWindows.has(windowId) || reopening.has(windowId))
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
async function syncWindow(windowId, force = false) {
    const frozen = () => !force && closingWindows.has(windowId);
    if (frozen())
        return;
    const window = await browser.windows.get(windowId, { populate: true }).catch(() => null);
    if (!isMirrorable(window))
        return;
    const name = await Name.load(windowId);
    if (!name) {
        unnamedSnapshots.set(windowId, await tabItems(window.tabs));
        return;
    }
    unnamedSnapshots.delete(windowId);
    const lsid = await ensureLsid(windowId, name);
    const folder = await ensureWindowFolder(lsid, name);
    if (frozen())
        return; // Started closing while we were busy
    const newCount = window.tabs.filter(tab => !SKIPPED_URLS.has(deplaceholderize(tab.url))).length;
    await History.beforeWrite(lsid, name, folder.id, newCount).catch(e => console.warn('Mirror: cannot keep a version', e));
    await writeTabs(window.tabs, folder.id, windowId, force);
}

/**
 * Get the window's lsid, creating one if needed. A window gets a new lsid if another open window already has the same one
 * (e.g. a window was reopened twice), so two windows never share one folder (SPEC trap 4).
 * @param {WindowId} windowId
 * @param {string} name
 * @returns {Promise<string>}
 */
function ensureLsid(windowId, name) {
    // One at a time per window, so two callers can't both make up a new lsid
    const promise = (lsidLocks.get(windowId) ?? Promise.resolve()).catch(() => {}).then(() => ensureLsidNow(windowId, name));
    lsidLocks.set(windowId, promise);
    promise.finally(() => lsidLocks.get(windowId) === promise && lsidLocks.delete(windowId)).catch(() => {});
    return promise;
}
/** @type {Map<WindowId, Promise<string>>} */ const lsidLocks = new Map();

/**
 * @param {WindowId} windowId
 * @param {string} name
 * @returns {Promise<string>}
 */
async function ensureLsidNow(windowId, name) {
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
 * Find the window's folder inside this device's folder, or create it. Keeps the folder title in step with the window name.
 * @param {string} lsid
 * @param {string} name
 * @returns {Promise<BNode>}
 */
async function ensureWindowFolder(lsid, name) {
    const folder = await findWindowFolder(lsid);
    const title = folderTitle(name, lsid, { keep: folder ? parseFolderTitle(folder.title)[3].keep : false });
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
async function writeTabs(tabs, folderId, windowId, force = false) {
    const frozen = () => !force && closingWindows.has(windowId);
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
        if (frozen())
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

    if (frozen())
        return;
    for (const node of current.slice(position)) {
        if (node.parentId !== folderId || !node.url)
            continue; // Subfolders and separators (e.g. in an imported Tab Stash folder) are left alone
        await browser.bookmarks.remove(node.id);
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
    // The "Live Sessions" folder can be anywhere (toolbar, menu, Other Bookmarks, inside another folder).
    // Moving it keeps its id, so the remembered id still works; otherwise look it up by title.
    const { _mirror_root_id } = await Storage.getDict(['_mirror_root_id']);
    const existing = _mirror_root_id && await getNode(_mirror_root_id);
    if (existing?.type === 'folder')
        return existing.id;
    const found = (await browser.bookmarks.search({ title: ROOT_TITLE }).catch(() => []))
        .filter(node => node.type === 'folder' && node.title === ROOT_TITLE)
        .sort((a, b) => (a.dateAdded ?? 0) - (b.dateAdded ?? 0)); // Oldest, if there are several
    const root = found[0] ?? await browser.bookmarks.create({ parentId: ROOT_PARENT_ID, title: ROOT_TITLE });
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
    if (!await getNode(await getDeviceFolderId()))
        deviceFolderIdPromise = null; // Removed (e.g. merged into another): look it up again
    const folderId = await getDeviceFolderId();
    await browser.bookmarks.update(folderId, { title: name });
    await mergeSameNameDevices().catch(e => console.warn('Mirror: cannot merge an older folder of this computer', e));
}

/**
 * A computer folder with this computer's name is this computer's (left behind when Live Sessions was reinstalled,
 * or from before the name was set). Merge it into this computer's folder.
 */
async function mergeSameNameDevices() {
    const [rootId, deviceFolderId] = [await findOrCreateRootFolder(), await getDeviceFolderId()];
    const [device] = await browser.bookmarks.get(deviceFolderId);
    const name = device.title.trim().toLowerCase();
    for (const folder of await browser.bookmarks.getChildren(rootId))
        if (folder.type === 'folder' && folder.id !== deviceFolderId && folder.title.trim().toLowerCase() === name)
            await mergeDeviceFolder(folder.id);
}

/** A made-up name from first run, e.g. "Windows (c4a7)": the user hasn't named this computer (or its settings were lost). */
const isMadeUpName = name => /^(Windows|Mac|Linux|Computer) \([0-9a-f]{4}\)$/.test(`${name}`.trim());

/**
 * After a reinstall, Live Sessions' settings are gone and it starts a new computer folder with a made-up name.
 * Find this computer's old folder and take it back:
 * - a folder holding a window whose id (kept by Firefox with the window) belongs to a window open here, or
 * - while this computer has a made-up name: a folder holding most of the named windows open here.
 */
async function findOwnOldFolder() {
    const [rootId, deviceFolderId] = [await findOrCreateRootFolder(), await getDeviceFolderId()];
    const [device] = await browser.bookmarks.get(deviceFolderId);
    const windows = (await browser.windows.getAll()).filter(isMirrorable);
    const lsids = new Set((await Promise.all(windows.map(w => browser.sessions.getWindowValue(w.id, LSID_KEY).catch(() => null)))).filter(Boolean));
    const names = new Set((await Promise.all(windows.map(w => Name.load(w.id).catch(() => '')))).filter(Boolean).map(n => n.trim().toLowerCase()));
    let best = null, bestScore = 0;
    for (const folder of await browser.bookmarks.getChildren(rootId)) {
        if (folder.type !== 'folder' || folder.id === deviceFolderId)
            continue;
        const windowFolders = (await browser.bookmarks.getChildren(folder.id)).filter(node => node.type === 'folder').map(node => parseFolderTitle(node.title));
        if (windowFolders.some(([, lsid]) => lsid && lsids.has(lsid))) {
            best = folder;
            break;
        }
        if (isMadeUpName(device.title) && names.size) {
            const score = windowFolders.filter(([name]) => names.has(name.trim().toLowerCase())).length / names.size;
            if (score > 0.5 && score > bestScore)
                [best, bestScore] = [folder, score];
        }
    }
    if (best)
        await adoptDeviceFolder(best.id);
}

/**
 * Another computer folder is really this computer's. If this computer has a made-up name, it takes the old folder
 * back (and its name); otherwise the old folder's windows are merged into this computer's folder.
 * @param {BNodeId} folderId
 * @returns {Promise<{ moved: number, binned: number, name: string }>}
 */
export async function adoptDeviceFolder(folderId) {
    const deviceFolderId = await getDeviceFolderId();
    const [[device], [old]] = await Promise.all([browser.bookmarks.get(deviceFolderId), browser.bookmarks.get(folderId)]);
    if (!isMadeUpName(device.title))
        return { ...await mergeDeviceFolder(folderId), name: device.title };
    // Become the old folder again: it's this computer's folder, with its name; anything saved meanwhile moves into it
    await Storage.set({ _mirror_device_folder_id: old.id });
    await browser.storage.session.set({ mirror_device_name: old.title });
    deviceFolderIdPromise = Promise.resolve(old.id);
    await Storage.set({ mirror_device_name: old.title });
    const result = await mergeDeviceFolder(device.id, { incomingIsNewer: true });
    console.info(`Mirror: this computer is "${old.title}" again (its folder was found after a reinstall)`);
    return { ...result, name: old.title };
}

/**
 * Treat another computer folder as this computer's: its windows move into this computer's folder. Windows this
 * computer already has (same lsid or same name) are older copies; they go to the Recycle bin, where they can be
 * restored. The emptied folder is removed.
 * @param {BNodeId} folderId - A folder directly inside Live Sessions
 * @returns {Promise<{ moved: number, binned: number }>}
 */
export async function mergeDeviceFolder(folderId, { incomingIsNewer = false } = {}) {
    const [rootId, deviceFolderId] = [await findOrCreateRootFolder(), await getDeviceFolderId()];
    const folder = await getNode(folderId);
    if (folder?.type !== 'folder' || folder.parentId !== rootId || folder.id === deviceFolderId)
        throw new Error('Not another computer folder');
    let moved = 0, binned = 0;
    // A few passes, in case a window is being saved into the old folder while this runs
    for (let pass = 0; pass < 3; pass++) {
        const children = await browser.bookmarks.getChildren(folderId);
        if (!children.length)
            break;
        const mine = (await browser.bookmarks.getChildren(deviceFolderId)).filter(node => node.type === 'folder');
        const match = (name, lsid) => mine.find(node => {
            const [n, l] = parseFolderTitle(node.title);
            return (lsid && l === lsid) || n.trim().toLowerCase() === name.trim().toLowerCase();
        });
        for (const child of children) {
            const [name, lsid] = child.type === 'folder' ? parseFolderTitle(child.title) : ['', null];
            const same = child.type === 'folder' ? match(name, lsid) : null;
            if (same && !incomingIsNewer) {
                await History.deleteFolder(child.id, name); // Older copy of a window this computer has
                binned++;
                continue;
            }
            if (same) {
                await History.deleteFolder(same.id, parseFolderTitle(same.title)[0]); // The old folder's copy is the older one
                mine.splice(mine.indexOf(same), 1);
                binned++;
            }
            await browser.bookmarks.move(child.id, { parentId: deviceFolderId });
            moved++;
        }
    }
    if (!(await browser.bookmarks.getChildren(folderId)).length)
        await browser.bookmarks.remove(folderId);
    console.info(`Mirror: merged computer folder "${folder.title}" into this computer's (${moved} moved, ${binned} to the Recycle bin)`);
    return { moved, binned };
}

/**
 * @param {BNodeId} id
 * @returns {Promise<BNode?>}
 */
const getNode = id => browser.bookmarks.get(id).then(nodes => nodes[0], () => null);


// ─── Reopening and opening saved tabs (used by the manager page) ───────────

/**
 * Reopen a saved window from one or more folders (e.g. this device's and another device's "School").
 * If one of the folders is this device's, the new window takes over that folder's lsid and keeps mirroring into it (R5);
 * otherwise the window is a copy and gets its own new folder on this device.
 * If this device's folder belongs to a window that is already open, that window is focused instead.
 * @param {BNodeId[]} folderIds
 * @returns {Promise<WindowId?>}
 */
export async function reopen(folderIds) {
    const deviceFolderId = await getDeviceFolderId();
    const folders = (await Promise.all(folderIds.map(getNode))).filter(folder => folder?.type === 'folder');
    if (!folders.length)
        return null;
    let ownFolder = folders.find(folder => folder.parentId === deviceFolderId);
    if (ownFolder && parseFolderTitle(ownFolder.title)[3].unnamed && folders.length === 1) {
        // An unnamed window kept under Closed: it comes back as an ordinary (unsaved) window, and leaves Closed
        const windowId = await openCopy({ folderIds: [ownFolder.id] });
        await browser.bookmarks.removeTree(ownFolder.id);
        await History.forgetClosed(parseFolderTitle(ownFolder.title)[1]);
        return windowId;
    }
    if (ownFolder && !parseFolderTitle(ownFolder.title)[1]) // Made by hand or imported: give it an lsid so the window keeps saving into it
        ownFolder = await adopt(ownFolder.id, parseFolderTitle(ownFolder.title)[0] || 'Window');
    const [name, ownLsid] = ownFolder ? parseFolderTitle(ownFolder.title) : [parseFolderTitle(folders[0].title)[0], null];

    if (ownLsid) {
        const openWindowId = [...mirroredWindows].find(([, info]) => info.lsid === ownLsid)?.[0];
        if (openWindowId && await browser.windows.get(openWindowId).catch(() => null)) {
            await browser.windows.update(openWindowId, { focused: true });
            return openWindowId;
        }
    }

    // Collect bookmarks: own folder first, then others, skipping repeated URLs
    const seen = new Set();
    /** @type {BNode[]} */ const bookmarks = [];
    for (const folder of ownFolder ? [ownFolder, ...folders.filter(f => f !== ownFolder)] : folders)
        for (const node of await browser.bookmarks.getChildren(folder.id))
            if (node.url && !seen.has(normalizeUrl(node.url))) {
                seen.add(normalizeUrl(node.url));
                bookmarks.push(node);
            }

    const window = await browser.windows.create({});
    const windowId = window.id;
    reopening.add(windowId);
    try {
        const uniqueName = (new Name.NameMap()).populate(await getOpenWindowNames()).uniquify(name);
        if (ownLsid) {
            await browser.sessions.setWindowValue(windowId, LSID_KEY, ownLsid);
            mirroredWindows.set(windowId, { lsid: ownLsid, name: uniqueName });
        }
        await Name.save(windowId, uniqueName);
        completeUpdate([[windowId, uniqueName]], 'system');

        if (bookmarks.length) {
            const discarded = !await Storage.getValue('load_reopened_tab');
            const tabs = await openBookmarkTabs(bookmarks, windowId, { discarded });
            if (tabs.length)
                await browser.tabs.remove(window.tabs[0].id).catch(() => {}); // The blank tab that came with the new window
        }
    } finally {
        reopening.delete(windowId);
    }
    if (!ownLsid)
        await ensureLsid(windowId, (await Name.load(windowId)) || name);
    schedule(windowId, 0);
    console.info(`Mirror: reopened "${name}" from ${folders.length} folder(s) as window ${windowId}`);
    return windowId;
}

// ─── Imported folders ───────────────────────────────────────────────────────

/**
 * Set up a folder that Live Sessions didn't make (e.g. copied from Winger or Tab Stash) as one of this device's saved windows:
 * move it into this device's folder and give it a name and an lsid. Its bookmarks are kept as they are.
 * @param {BNodeId} folderId - Must be inside the Live Sessions folder
 * @param {string} name
 * @returns {Promise<BNode>}
 */
export async function adopt(folderId, name) {
    name = Name.validify(name ?? '');
    if (!name)
        throw new Error('A name is needed');
    const [folder, deviceFolderId] = await Promise.all([getNode(folderId), getDeviceFolderId()]);
    const { rootId } = await getFolderIds();
    if (folder?.type !== 'folder' || !await isInside(folder, rootId) || folder.id === deviceFolderId)
        throw new Error('Only folders inside the Live Sessions folder can be set up');
    const [, oldLsid, stashed] = parseFolderTitle(folder.title);
    if (oldLsid && folder.parentId === deviceFolderId)
        throw new Error('This folder is already a saved window');
    if (folder.parentId !== deviceFolderId)
        await browser.bookmarks.move(folderId, { parentId: deviceFolderId });
    await browser.bookmarks.update(folderId, { title: folderTitle(name, newLsid(), { stashed }) });
    console.info(`Mirror: set up folder ${folderId} as "${name}"`);
    return getNode(folderId);
}

/**
 * @param {BNode} node
 * @param {BNodeId} ancestorId
 * @returns {Promise<boolean>}
 */
async function isInside(node, ancestorId) {
    for (let depth = 0; node?.parentId && depth < 20; depth++) {
        if (node.parentId === ancestorId)
            return true;
        node = await getNode(node.parentId);
    }
    return false;
}


// ─── Stashing ───────────────────────────────────────────────────────────────

/**
 * Stash a window: save its tabs one last time, mark its folder as stashed, then close it.
 * The window then shows under "Stashed" in the manager; reopening it clears the mark (the next sync rewrites the title).
 * @param {WindowId} windowId
 */
export async function stash(windowId, { until, note } = {}) {
    const window = await browser.windows.get(windowId).catch(() => null);
    if (!isMirrorable(window))
        throw new Error('Private windows can’t be stashed');
    const name = await Name.load(windowId);
    if (!name)
        throw new Error('Name the window before stashing it');

    closingWindows.add(windowId); // Other syncs of this window now stop; wait for any that already started
    cancel(windowId);
    while (running.has(windowId))
        await running.get(windowId);
    try {
        await syncWindow(windowId, true); // Make sure the folder has the latest tabs
        const lsid = await ensureLsid(windowId, name);
        const folder = await findWindowFolder(lsid);
        if (!folder)
            throw new Error('Could not find the window’s saved folder');
        await browser.bookmarks.update(folder.id, { title: folderTitle(name, lsid, { stashed: true, keep: true, until, note }) });
        // Closing the last window would quit Firefox
        const normalWindows = await browser.windows.getAll({ windowTypes: ['normal'] });
        if (normalWindows.length <= 1)
            await browser.windows.create({});
        ownRemovals.add(windowId);
        await browser.windows.remove(windowId);
        await History.markClosed(lsid); // Its time under Stashed starts now
        if (until)
            scheduleSnooze(folder.id, until);
        console.info(`Mirror: stashed window ${windowId} into folder ${folder.id}`);
    } catch (e) {
        closingWindows.delete(windowId);
        schedule(windowId, 0); // The next sync also clears the stashed mark from the title
        throw e;
    }
}

/**
 * Move a closed window of this device between "Closed" and "Stashed".
 * @param {BNodeId} folderId
 * @param {boolean} stashed
 */
export async function setStashed(folderId, stashed, { until, note } = {}) {
    const [folder, deviceFolderId] = await Promise.all([getNode(folderId), getDeviceFolderId()]);
    if (folder?.type !== 'folder' || folder.parentId !== deviceFolderId)
        throw new Error('Only this device’s saved windows can be changed');
    const [name, lsid] = parseFolderTitle(folder.title);
    if (!lsid)
        return;
    if (await windowIdOfLsid(lsid))
        return; // The window is open; it is neither closed nor stashed
    const meta = parseFolderTitle(folder.title)[3];
    await browser.bookmarks.update(folderId, { title: folderTitle(name, lsid, { ...meta, stashed, keep: stashed, woke: false, until: until ?? meta.until, note: note ?? meta.note, unnamed: stashed ? false : meta.unnamed }) });
    if (stashed && until)
        scheduleSnooze(folderId, until);
    await History.markClosed(lsid); // Its time under Closed or Stashed starts now
}

/**
 * Change a stashed window's snooze time (0 = no snooze) and/or note.
 * @param {BNodeId} folderId
 * @param {{ until?: number, note?: string, clearWoke?: boolean }} info
 */
export async function setStashInfo(folderId, { until, note, clearWoke }) {
    const [folder, deviceFolderId] = await Promise.all([getNode(folderId), getDeviceFolderId()]);
    if (folder?.type !== 'folder' || folder.parentId !== deviceFolderId)
        throw new Error('Only this device’s saved windows can be changed');
    const [name, lsid, , meta] = parseFolderTitle(folder.title);
    if (!lsid || !meta.stashed)
        throw new Error('Only stashed windows have a snooze and a note');
    const next = { ...meta, woke: until || clearWoke ? false : meta.woke };
    if (until !== undefined) next.until = until || undefined;
    if (note !== undefined) next.note = note.trim() || undefined;
    await browser.bookmarks.update(folderId, { title: folderTitle(name, lsid, next) });
    if (until)
        scheduleSnooze(folderId, until);
    else if (until === 0)
        browser.alarms?.clear(SNOOZE_ALARM + folderId);
}


/**
 * Open a copy of a window in a new window: from saved folders (any device) or from an open window.
 * The source is left untouched. With no name the copy is an ordinary unsaved window; with a name it is saved as a new window
 * of its own (new lsid and folder).
 * @param {Object} source
 * @param {BNodeId[]} [source.folderIds] - Saved windows to copy (their tabs are merged, repeated URLs skipped)
 * @param {WindowId} [source.windowId] - Open window to duplicate
 * @param {{ title: string, url?: string }[]} [source.bookmarks] - Bookmark data to open (e.g. a saved version)
 * @param {string} [name]
 * @returns {Promise<WindowId>}
 */
export async function openCopy({ folderIds, windowId: sourceWindowId, bookmarks }, name = '') {
    /** @type {{ title: string, url: string }[]} */ let items = bookmarks?.filter(b => b.url) ?? [];
    let incognito = false;
    if (sourceWindowId) {
        const window = await browser.windows.get(sourceWindowId, { populate: true });
        incognito = window.incognito;
        const tabs = window.tabs.filter(tab => !SKIPPED_URLS.has(deplaceholderize(tab.url)));
        await StashProp.Tab.prepare(tabs);
        items = tabs.map(tab => {
            delete tab.stashId; // Opener (parent) links are not copied
            delete tab.stashParentId;
            const url = deplaceholderize(tab.url);
            return { url, title: StashProp.Tab.stringify(tab, '') || url };
        });
    } else {
        const seen = new Set();
        for (const folderId of folderIds ?? [])
            for (const node of await browser.bookmarks.getChildren(folderId).catch(() => []))
                if (node.url && !seen.has(normalizeUrl(node.url))) {
                    seen.add(normalizeUrl(node.url));
                    items.push(node);
                }
    }

    const window = await browser.windows.create({ incognito });
    const windowId = window.id;
    reopening.add(windowId); // Don't save a half-filled window
    try {
        if (name) {
            const uniqueName = (new Name.NameMap()).populate(await getOpenWindowNames()).uniquify(name);
            await Name.save(windowId, uniqueName);
            completeUpdate([[windowId, uniqueName]], 'user');
        }
        if (items.length) {
            const discarded = !await Storage.getValue('load_reopened_tab');
            const tabs = await openBookmarkTabs(items, windowId, { discarded });
            if (tabs.length)
                await browser.tabs.remove(window.tabs[0].id).catch(() => {});
        }
    } finally {
        reopening.delete(windowId);
    }
    if (name && !incognito) {
        await ensureLsid(windowId, (await Name.load(windowId)) || name);
        schedule(windowId, 0);
    }
    console.info(`Mirror: opened a copy (${items.length} tabs) as window ${windowId}${name ? ` named "${name}"` : ''}`);
    return windowId;
}

// ─── Versions, Recycle bin, merging, tidying (used by the manager and menus) ──

/**
 * Asks Firefox rather than trusting `mirroredWindows`, which can lag behind while windows open and close.
 * @param {string} lsid
 * @returns {Promise<WindowId?>} The open window mirroring into this lsid, if any
 */
async function windowIdOfLsid(lsid) {
    for (const window of await browser.windows.getAll())
        if (await browser.sessions.getWindowValue(window.id, LSID_KEY).catch(() => null) === lsid)
            return window.id;
    return null;
}

/**
 * @returns {Promise<Set<string>>} The lsids of all open windows
 */
export async function getOpenLsidSet() {
    const windows = await browser.windows.getAll();
    const lsids = await Promise.all(windows.map(window => browser.sessions.getWindowValue(window.id, LSID_KEY).catch(() => null)));
    return new Set(lsids.filter(Boolean));
}

/**
 * Put a saved version back.
 * - 'copy': open it as an unsaved window.
 * - 'replace': make the saved window's tabs match the version (only while the window is closed). The tabs it had are kept as a version first.
 * - 'add': open the version's tabs that the open window doesn't have.
 * @param {string} lsid
 * @param {number} time - Identifies the version
 * @param {'copy' | 'replace' | 'add'} mode
 * @returns {Promise<number | WindowId>} Window id for 'copy'; number of tabs added for 'add'; tab count for 'replace'
 */
export async function restoreVersion(lsid, time, mode) {
    const version = (await History.getVersions(lsid)).find(v => v.time === time);
    if (!version)
        throw new Error('That version is no longer kept');
    if (mode === 'copy')
        return openCopy({ bookmarks: version.tabs });
    const windowId = await windowIdOfLsid(lsid);
    if (mode === 'add') {
        if (!windowId)
            throw new Error('The window is not open');
        return addMissingTabs(version.tabs, windowId);
    }
    if (windowId)
        throw new Error('Close the window first, or add the missing tabs instead');
    const folder = await findWindowFolder(lsid);
    if (!folder)
        throw new Error('The saved window was not found');
    await History.beforeWrite(lsid, parseFolderTitle(folder.title)[0], folder.id, 0); // Keep what's there now
    for (const node of await browser.bookmarks.getChildren(folder.id))
        if (node.url)
            await browser.bookmarks.remove(node.id);
    await History.createBookmarks(version.tabs, folder.id);
    return version.tabs.length;
}

/**
 * Put a deleted saved window back into this device's folder. If its lsid is in use again, it gets a new one.
 * @param {string} id
 * @returns {Promise<BNode>}
 */
export async function restoreDeleted(id) {
    const entry = await History.takeFromTrash(id);
    if (!entry)
        throw new Error('That window is no longer kept');
    if (entry.loose) { // An unnamed closed window: back to Closed windows, still not in bookmarks
        await History.addLoose({ name: entry.name, children: entry.children });
        return null;
    }
    let [name, lsid, stashed] = parseFolderTitle(entry.title);
    if (!lsid || await findWindowFolder(lsid) || await windowIdOfLsid(lsid))
        lsid = newLsid();
    const folder = await browser.bookmarks.create({ parentId: await getDeviceFolderId(), title: folderTitle(name || entry.name, lsid, { ...parseFolderTitle(entry.title)[3], stashed }) });
    await History.createBookmarks(entry.children, folder.id);
    if (!stashed)
        await History.markClosed(lsid); // A fresh start under Closed
    return folder;
}

/**
 * Delete a saved window's folder, keeping it in the Recycle bin. Only folders inside Live Sessions.
 * @param {BNodeId} folderId
 */
export async function deleteSaved(folderId) {
    const [folder, { rootId }] = await Promise.all([getNode(folderId), getFolderIds()]);
    if (folder?.type !== 'folder' || !await isInside(folder, rootId))
        throw new Error('Only saved windows can be deleted here');
    const [name, lsid] = parseFolderTitle(folder.title);
    if (lsid && await windowIdOfLsid(lsid))
        throw new Error('Close the window first');
    await History.deleteFolder(folderId, name);
}

/**
 * Add tabs (as bookmark data) that a window or saved window doesn't have yet.
 * @param {BNodeId} sourceFolderId - e.g. another device's copy of the same window
 * @param {{ windowId?: WindowId, folderId?: BNodeId }} target
 * @returns {Promise<number>} How many were added
 */
export async function mergeFrom(sourceFolderId, { windowId, folderId }) {
    const source = (await browser.bookmarks.getChildren(sourceFolderId)).filter(node => node.url);
    if (windowId)
        return addMissingTabs(source, windowId);
    const have = new Set((await browser.bookmarks.getChildren(folderId)).filter(n => n.url).map(n => normalizeUrl(n.url)));
    const missing = source.filter(node => !have.has(normalizeUrl(node.url)));
    for (const { title, url } of missing)
        await browser.bookmarks.create({ parentId: folderId, title, url }).catch(() => {});
    return missing.length;
}

/**
 * @param {{ title: string, url?: string }[]} bookmarks
 * @param {WindowId} windowId
 * @returns {Promise<number>}
 */
async function addMissingTabs(bookmarks, windowId) {
    const tabs = await browser.tabs.query({ windowId });
    const have = new Set(tabs.map(tab => normalizeUrl(deplaceholderize(tab.url))));
    const seen = new Set();
    const missing = bookmarks.filter(({ url }) => {
        const key = url && normalizeUrl(url);
        if (!key || have.has(key) || seen.has(key))
            return false;
        seen.add(key);
        return true;
    });
    if (missing.length)
        await openBookmarkTabs(missing, windowId, { discarded: true });
    return missing.length;
}

/**
 * Close repeated tabs in a window (keeping the active one, else the first), or remove repeated bookmarks in a saved window.
 * @param {{ windowId?: WindowId, folderId?: BNodeId }} target
 * @returns {Promise<number>} How many were removed
 */
export async function removeDuplicates({ windowId, folderId }) {
    if (windowId) {
        const tabs = await browser.tabs.query({ windowId });
        const keep = new Map();
        for (const tab of tabs) {
            const key = normalizeUrl(deplaceholderize(tab.url));
            if (SKIPPED_URLS.has(deplaceholderize(tab.url)))
                continue;
            const kept = keep.get(key);
            if (!kept || (tab.active && !kept.active) || (tab.pinned && !kept.pinned))
                keep.set(key, tab);
        }
        const keepIds = new Set([...keep.values()].map(tab => tab.id));
        const remove = tabs.filter(tab => !keepIds.has(tab.id) && !SKIPPED_URLS.has(deplaceholderize(tab.url)));
        if (remove.length)
            await browser.tabs.remove(remove.map(tab => tab.id));
        return remove.length;
    }
    const seen = new Set();
    let removed = 0;
    for (const node of await browser.bookmarks.getChildren(folderId)) {
        if (!node.url)
            continue;
        const key = normalizeUrl(node.url);
        if (seen.has(key)) {
            await browser.bookmarks.remove(node.id);
            removed++;
        }
        seen.add(key);
    }
    return removed;
}

/**
 * Put tabs (closing them) or links into one of this device's saved windows that is closed.
 * @param {BNodeId} folderId
 * @param {{ tabIds?: number[], links?: { url: string, title: string }[] }} what
 * @returns {Promise<number>} How many were saved
 */
export async function saveToFolder(folderId, { tabIds = [], links = [], index }) {
    const [folder, deviceFolderId] = await Promise.all([getNode(folderId), getDeviceFolderId()]);
    const lsid = folder && parseFolderTitle(folder.title)[1];
    if (folder?.parentId !== deviceFolderId || !lsid)
        throw new Error("Not one of this computer's saved windows");
    if (await windowIdOfLsid(lsid))
        throw new Error('That window is open');
    /** @type {{ url: string, title: string }[]} */ let items = links;
    /** @type {Tab[]} */ let tabs = [];
    if (tabIds.length) {
        tabs = (await Promise.all(tabIds.map(id => browser.tabs.get(id).catch(() => null))))
            .filter(tab => tab && !tab.incognito && !SKIPPED_URLS.has(deplaceholderize(tab.url)));
        const copies = tabs.map(tab => ({ ...tab }));
        await StashProp.Tab.prepare(copies);
        items = copies.map(tab => {
            delete tab.stashId;
            delete tab.stashParentId;
            const url = deplaceholderize(tab.url);
            return { url, title: StashProp.Tab.stringify(tab, folderId) || url };
        });
    }
    let saved = 0;
    for (const { url, title } of items)
        if (await browser.bookmarks.create({ parentId: folderId, url, title, ...(index >= 0 ? { index: index + saved } : {}) }).then(() => true, () => false))
            saved++;
    if (tabs.length && saved)
        await browser.tabs.remove(tabs.map(tab => tab.id));
    return saved;
}

// ─── Merging windows ────────────────────────────────────────────────────────

/**
 * @typedef WindowRef
 * @property {WindowId} [windowId] - An open window
 * @property {BNodeId} [folderId] - A saved window's folder (closed, stashed, imported, or another device's)
 */

/**
 * Merge windows into one. Tabs the target already has are skipped. Each source then goes away: an open source window
 * closes, and a source saved on this device moves to the Recycle bin (so a merge can be undone). Other devices' folders
 * are only copied from, never changed.
 * @param {WindowRef[]} sources
 * @param {WindowRef} target
 * @returns {Promise<{ added: number, merged: number }>}
 */
export async function mergeWindows(sources, target) {
    const [{ rootId }, deviceFolderId] = await Promise.all([getFolderIds(), getDeviceFolderId()]);
    const targetWindow = target.windowId && await browser.windows.get(target.windowId).catch(() => null);
    const targetFolder = !targetWindow && target.folderId && await getNode(target.folderId);
    if (!targetWindow && !(targetFolder?.parentId === deviceFolderId))
        throw new Error('Merge into an open window or one of this computer’s saved windows');
    if (targetFolder && await windowIdOfLsid(parseFolderTitle(targetFolder.title)[1]))
        throw new Error('That saved window is open; merge into the open window instead');

    let added = 0, merged = 0;
    for (const source of sources) {
        if (source.windowId && source.windowId === target.windowId || source.folderId && source.folderId === target.folderId)
            continue;
        if (source.windowId) {
            const window = await browser.windows.get(source.windowId, { populate: true }).catch(() => null);
            if (!window)
                continue;
            if (targetFolder && window.incognito)
                throw new Error('Private windows can’t be merged into a saved window');
            const folder = await freezeForClosing(window);
            added += targetWindow
                ? await moveMissingTabs(window.tabs, target.windowId)
                : await saveToFolderUnchecked(target.folderId, window.tabs);
            const normalWindows = await browser.windows.getAll({ windowTypes: ['normal'] });
            if (normalWindows.length <= 1)
                await browser.windows.create({});
            ownRemovals.add(window.id);
            await browser.windows.remove(window.id).catch(() => ownRemovals.delete(window.id));
            if (folder)
                await History.deleteFolder(folder.id, parseFolderTitle(folder.title)[0]);
        } else if (source.folderId) {
            const folder = await getNode(source.folderId);
            if (folder?.type !== 'folder' || !await isInside(folder, rootId))
                continue;
            if (await windowIdOfLsid(parseFolderTitle(folder.title)[1]))
                throw new Error(`"${parseFolderTitle(folder.title)[0]}" is open; merge the open window instead`);
            added += await mergeFrom(folder.id, targetWindow ? { windowId: target.windowId } : { folderId: target.folderId });
            const isOtherDevices = folder.parentId !== deviceFolderId && !!parseFolderTitle(folder.title)[1];
            if (!isOtherDevices) // This device's, or an imported folder; another device's copy is left for that device
                await History.deleteFolder(folder.id, parseFolderTitle(folder.title)[0]);
        }
        merged++;
    }
    if (targetWindow && await Name.load(target.windowId))
        schedule(target.windowId, 0);
    console.info(`Mirror: merged ${merged} window(s) into ${target.windowId ? `window ${target.windowId}` : `folder ${target.folderId}`}, ${added} tab(s) added`);
    return { added, merged };
}

/**
 * Stop syncing a window that's about to close, after saving its latest tabs. Returns its folder, if it has one.
 * @param {Window} window
 * @returns {Promise<BNode?>}
 */
async function freezeForClosing(window) {
    const windowId = window.id;
    const name = isMirrorable(window) ? await Name.load(windowId) : '';
    closingWindows.add(windowId);
    cancel(windowId);
    while (running.has(windowId))
        await running.get(windowId);
    if (!name)
        return null;
    await syncWindow(windowId, true);
    const lsid = await browser.sessions.getWindowValue(windowId, LSID_KEY);
    return lsid ? findWindowFolder(lsid) : null;
}

/**
 * Move tabs into a window, closing (instead of moving) those whose address the window already has.
 * @param {Tab[]} tabs
 * @param {WindowId} windowId
 * @returns {Promise<number>} How many were moved
 */
async function moveMissingTabs(tabs, windowId) {
    const have = new Set((await browser.tabs.query({ windowId })).map(tab => normalizeUrl(deplaceholderize(tab.url))));
    const move = [];
    for (const tab of tabs) {
        const url = deplaceholderize(tab.url);
        const key = normalizeUrl(url);
        if (SKIPPED_URLS.has(url) || have.has(key))
            continue;
        have.add(key);
        move.push(tab);
    }
    if (move.length)
        await Action.execute({ action: 'send', tabs: move, windowId }); // Moves, or reopens across private/non-private
    return move.length;
}

/**
 * Bookmark tabs into a folder (skipping addresses already there). Doesn't close them.
 * @param {BNodeId} folderId
 * @param {Tab[]} tabs
 * @returns {Promise<number>}
 */
async function saveToFolderUnchecked(folderId, tabs) {
    const have = new Set((await browser.bookmarks.getChildren(folderId)).filter(n => n.url).map(n => normalizeUrl(n.url)));
    const copies = tabs.filter(tab => !SKIPPED_URLS.has(deplaceholderize(tab.url)) && !have.has(normalizeUrl(deplaceholderize(tab.url)))).map(tab => ({ ...tab }));
    await StashProp.Tab.prepare(copies);
    let saved = 0;
    for (const tab of copies) {
        delete tab.stashId;
        delete tab.stashParentId;
        const url = deplaceholderize(tab.url);
        if (have.has(normalizeUrl(url)))
            continue;
        have.add(normalizeUrl(url));
        if (await browser.bookmarks.create({ parentId: folderId, url, title: StashProp.Tab.stringify(tab, folderId) || url }).then(() => true, () => false))
            saved++;
    }
    return saved;
}

// ─── Closed windows: unnamed ones kept, unused ones expire ───────────────────

/**
 * Tabs as bookmark data (title carries pinned, container, group…).
 * @param {Tab[]} tabs
 * @returns {Promise<{ title: string, url: string }[]>}
 */
async function tabItems(tabs) {
    tabs = tabs.filter(tab => !SKIPPED_URLS.has(deplaceholderize(tab.url))).map(tab => ({ ...tab }));
    await StashProp.Tab.prepare(tabs);
    return tabs.map(tab => {
        delete tab.stashId;
        delete tab.stashParentId;
        const url = deplaceholderize(tab.url);
        return { url, title: StashProp.Tab.stringify(tab, '') || url };
    });
}

/**
 * Keep a closed unnamed window under "Closed windows", named after its first tab. It's kept in local storage (this device
 * only), not in bookmarks; naming or stashing it turns it into a saved window.
 * @param {{ title: string, url: string }[]} items
 * @returns {Promise<import('./history.js').LooseWindow?>}
 */
export async function saveClosedUnnamed(items) {
    if (!items.length)
        return null;
    const first = items[0];
    const name = (StashProp.parseTitleJSON(first.title)[0] || hostOf(first.url) || 'Window').slice(0, 60);
    const entry = await History.addLoose({ name, children: items });
    console.info(`Mirror: kept closed unnamed window "${name}" (${items.length} tabs)`);
    return entry;
}

/**
 * Open an unnamed closed window again, as an ordinary (unnamed) window. It leaves "Closed windows".
 * @param {string} id
 * @returns {Promise<WindowId?>}
 */
export async function openLoose(id) {
    const entry = (await History.getLoose()).find(e => e.id === id);
    if (!entry)
        throw new Error('That window is no longer kept');
    const windowId = await openCopy({ bookmarks: flatBookmarks(entry.children) });
    await History.takeLoose(id);
    return windowId;
}

/**
 * Name an unnamed closed window, keeping it as a saved window (closed or stashed).
 * @param {string} id
 * @param {string} name
 * @param {{ stashed?: boolean, until?: number, note?: string }} [options]
 * @returns {Promise<BNode>}
 */
export async function keepLoose(id, name, { stashed = false, until, note } = {}) {
    name = Name.validify(name ?? '');
    if (!name)
        throw new Error('A name is needed');
    const entry = await History.takeLoose(id);
    if (!entry)
        throw new Error('That window is no longer kept');
    const lsid = newLsid();
    const folder = await browser.bookmarks.create({ parentId: await getDeviceFolderId(), title: folderTitle(name, lsid, { stashed, keep: stashed, until, note }) });
    await History.createBookmarks(entry.children, folder.id);
    if (stashed && until)
        scheduleSnooze(folder.id, until);
    await History.markClosed(lsid);
    return folder;
}

/**
 * @param {import('./history.js').BookmarkData[]} children
 * @returns {{ title: string, url: string }[]}
 */
const flatBookmarks = children => children.flatMap(child => child.url ? [{ title: child.title, url: child.url }] : flatBookmarks(child.children ?? []));

/**
 * A named window was closed. A stash window (stashed once, not since set to close normally) goes back under
 * "Stashed windows"; any other goes under "Closed windows".
 * @param {string} lsid
 */
async function stashClosed(lsid) {
    if (await windowIdOfLsid(lsid))
        return; // Came back (e.g. restored)
    const folder = await findWindowFolder(lsid);
    if (folder) {
        const [name, , stashed, meta] = parseFolderTitle(folder.title);
        if (meta.keep && !stashed)
            await browser.bookmarks.update(folder.id, { title: folderTitle(name, lsid, { keep: true, note: meta.note, stashed: true }) });
    }
    await History.markClosed(lsid); // Its time under Stashed or Closed starts now
}

/**
 * Make a window a stash window (goes back to Stashed whenever it's closed) or an ordinary one.
 * @param {BNodeId} folderId
 * @param {boolean} keep
 */
export async function setKeepStashed(folderId, keep) {
    const [folder] = await browser.bookmarks.get(folderId);
    const [name, lsid, stashed, meta] = parseFolderTitle(folder.title);
    if (!lsid)
        throw new Error('Not a Live Sessions window');
    if (stashed && !keep)
        throw new Error('Move it to Closed windows instead');
    await browser.bookmarks.update(folderId, { title: folderTitle(name, lsid, { ...meta, keep }) });
}

/**
 * Earlier versions kept unnamed closed windows as bookmark folders: move them to local storage.
 */
async function migrateUnnamedFolders() {
    const deviceFolderId = await getDeviceFolderId();
    const [[tree], times] = await Promise.all([browser.bookmarks.getSubTree(deviceFolderId), History.getClosedTimes()]);
    for (const folder of tree.children ?? []) {
        if (folder.url)
            continue;
        const [name, lsid, stashed, meta] = parseFolderTitle(folder.title);
        if (!meta.unnamed || stashed || await windowIdOfLsid(lsid))
            continue;
        await History.addLoose({ name, children: (folder.children ?? []).map(History.toData), time: times[lsid] ?? folder.dateAdded ?? Date.now() });
        await browser.bookmarks.removeTree(folder.id);
        await History.forgetClosed(lsid);
    }
}

/** @param {string} url @returns {string} */
const hostOf = url => { try { return new URL(url).hostname; } catch { return ''; } };

/**
 * Firefox may have kept an unnamed window as "closed" while quitting, then restored it. Drop such recent copies.
 */
async function dropRestoredUnnamed() {
    const recent = Date.now() - 15 * 60 * 1000;
    const [loose, windows] = await Promise.all([History.getLoose(), browser.windows.getAll({ populate: true, windowTypes: ['normal'] })]);
    const openSets = windows.map(window => window.tabs.map(tab => normalizeUrl(deplaceholderize(tab.url))).filter(Boolean).sort().join('\n'));
    for (const entry of loose) {
        if (!(entry.time > recent))
            continue;
        const set = flatBookmarks(entry.children).map(b => normalizeUrl(b.url)).sort().join('\n');
        if (set && openSets.includes(set))
            await History.takeLoose(entry.id);
    }
}

/**
 * Closed windows unused for longer than the "closed_expire_days" setting, and stashed windows kept longer than
 * "stashed_expire_days" (0 = never, the default), move to the Recycle bin. Snoozed stashes wait until they're back.
 * @returns {Promise<number>} How many expired
 */
export async function expireClosed() {
    const days = clampDays(await Storage.getValue('closed_expire_days'), 14);
    const stashDays = clampDays(await Storage.getValue('stashed_expire_days'), 0);
    const deviceFolderId = await getDeviceFolderId();
    const [folders, openLsids, times] = await Promise.all([
        browser.bookmarks.getChildren(deviceFolderId),
        getOpenLsidSet(),
        History.getClosedTimes(),
    ]);
    const now = Date.now();
    const seen = new Set();
    let expired = 0, changed = false;
    for (const folder of folders) {
        if (folder.url)
            continue;
        const [name, lsid, stashed, meta] = parseFolderTitle(folder.title);
        if (!lsid || openLsids.has(lsid))
            continue;
        seen.add(lsid);
        const limit = stashed ? (meta.until > now ? 0 : stashDays) : days;
        if (!times[lsid]) { // First time seen closed or stashed (e.g. older folders, set-up imports): the clock starts now
            times[lsid] = now;
            changed = true;
        } else if (limit > 0 && now - times[lsid] > limit * 86400000) {
            await History.deleteFolder(folder.id, name);
            delete times[lsid];
            changed = true;
            expired++;
        }
    }
    for (const lsid of Object.keys(times))
        if (!seen.has(lsid) && !openLsids.has(lsid)) { delete times[lsid]; changed = true; }
    if (changed)
        await History.setClosedTimes(times);
    if (days > 0)
        for (const entry of await History.getLoose())
            if (now - entry.time > days * 86400000) {
                await History.looseToTrash(entry.id);
                expired++;
            }
    if (expired)
        console.info(`Mirror: ${expired} expired window(s) moved to the Recycle bin`);
    return expired;
}

// ─── Snoozed stashes ────────────────────────────────────────────────────────

/**
 * @param {BNodeId} folderId
 * @param {number} until
 */
function scheduleSnooze(folderId, until) {
    browser.alarms?.create(SNOOZE_ALARM + folderId, { when: Math.max(until, Date.now() + 1000) });
}

/** Set an alarm for every snoozed stash on this device (alarms don't survive a restart). */
async function scheduleSnoozes() {
    const deviceFolderId = await getDeviceFolderId();
    for (const folder of await browser.bookmarks.getChildren(deviceFolderId)) {
        const [, lsid, stashed, meta] = parseFolderTitle(folder.title);
        if (lsid && stashed && meta.until)
            scheduleSnooze(folder.id, meta.until);
    }
}

/** @param {{ name: string }} alarm */
async function onAlarm({ name }) {
    if (name === EXPIRE_ALARM)
        return expireClosed().catch(e => console.warn('Mirror: cannot expire closed windows', e));
    if (name.startsWith(SNOOZE_ALARM))
        return wake(name.slice(SNOOZE_ALARM.length)).catch(e => console.warn('Mirror: cannot wake stash', e));
}

/**
 * A snooze is over: reopen the window, or (by setting) mark it and send a notification.
 * @param {BNodeId} folderId
 */
export async function wake(folderId) {
    const folder = await getNode(folderId);
    if (!folder)
        return;
    const [name, lsid, stashed, meta] = parseFolderTitle(folder.title);
    if (!lsid || !stashed || !meta.until || meta.until > Date.now() + 5000)
        return;
    if (await Storage.getValue('snooze_action') === 'notify') {
        await browser.bookmarks.update(folderId, { title: folderTitle(name, lsid, { ...meta, until: undefined, woke: true }) });
        await History.markClosed(lsid); // Back now: its time under Stashed starts again
        notify(folderId, `"${name}" is back`, meta.note ? `${meta.note}\nClick to open it.` : 'Its snooze is over. Click to open it.');
    } else {
        await reopen([folderId]);
        notify(null, `"${name}" is back`, meta.note || 'Reopened from your stash.');
    }
}

/**
 * @param {BNodeId?} folderId - Clicking the notification reopens this saved window
 * @param {string} title
 * @param {string} message
 */
function notify(folderId, title, message) {
    browser.notifications?.create(folderId ? SNOOZE_ALARM + folderId : '', {
        type: 'basic', iconUrl: browser.runtime.getURL('icons/live-sessions.svg'), title, message,
    }).catch(() => {});
}

/** @param {string} notificationId */
function onNotificationClicked(notificationId) {
    if (notificationId.startsWith(SNOOZE_ALARM))
        reopen([notificationId.slice(SNOOZE_ALARM.length)]).catch(e => console.warn('Mirror: cannot reopen', e));
}

// ─── Backup ─────────────────────────────────────────────────────────────────

export const BACKUP_FORMAT = 'live-sessions-backup';

/**
 * Everything in the Live Sessions folder (every device), as plain data.
 * @returns {Promise<Object>}
 */
export async function exportBackup() {
    const { rootId } = await getFolderIds();
    const [root] = await browser.bookmarks.getSubTree(rootId);
    return {
        format: BACKUP_FORMAT,
        version: 1,
        exportedAt: new Date().toISOString(),
        device: await getDeviceName(),
        folders: (root.children ?? []).filter(node => !node.url).map(History.toData),
    };
}

/**
 * Bring a backup back as plain folders inside "Live Sessions / Imported <date>". They show under "Needs setup" in the
 * manager, so nothing collides with windows that exist now; pick the ones to keep and set them up.
 * @param {Object} backup
 * @returns {Promise<number>} How many windows were brought in
 */
export async function importBackup(backup) {
    if (backup?.format !== BACKUP_FORMAT || !Array.isArray(backup.folders))
        throw new Error('This is not a Live Sessions backup file');
    /** @type {{ name: string, children: History.BookmarkData[] }[]} */ const windows = [];
    const isWindow = folder => folder.children?.some(child => child.url);
    for (const folder of backup.folders) {
        if (isWindow(folder)) { // A window folder sitting directly in Live Sessions
            windows.push({ name: parseFolderTitle(folder.title)[0], children: folder.children });
            continue;
        }
        for (const child of folder.children ?? [])
            if (!child.url && child.children)
                windows.push({ name: parseFolderTitle(child.title)[0], children: child.children });
    }
    if (!windows.length)
        return 0;
    const { rootId } = await getFolderIds();
    const stamp = (backup.exportedAt ?? new Date().toISOString()).slice(0, 16).replace('T', ' ');
    const holder = await browser.bookmarks.create({ parentId: rootId, title: `Imported ${stamp}` });
    for (const { name, children } of windows) {
        const folder = await browser.bookmarks.create({ parentId: holder.id, title: name || 'Window' });
        await History.createBookmarks(children, folder.id);
    }
    return windows.length;
}

/**
 * Open bookmarks as tabs in a window, restoring annotated tab properties (pinned, container, group...).
 * @param {BNodeId[]} bookmarkIds
 * @param {WindowId} windowId
 * @param {number} [index] - Position for the first tab; default is the end
 * @param {boolean} [activate] - Focus the first opened tab
 * @returns {Promise<Tab[]>}
 */
export async function openBookmarks(bookmarkIds, windowId, index, activate = false) {
    const bookmarks = (await Promise.all(bookmarkIds.map(getNode))).filter(node => node?.url);
    const tabs = await openBookmarkTabs(bookmarks, windowId, { index });
    if (activate && tabs[0]) {
        await browser.tabs.update(tabs[0].id, { active: true });
        await browser.windows.update(windowId, { focused: true });
    }
    return tabs;
}

/**
 * Open kept tabs (bookmark-like data, e.g. from a closed unnamed window) in a window, restoring container, pinned...
 * @param {{ title: string, url: string }[]} links
 * @param {WindowId} windowId
 * @param {number} [index]
 * @param {boolean} [activate]
 * @returns {Promise<Tab[]>}
 */
export async function openLinks(links, windowId, index, activate = false) {
    const tabs = await openBookmarkTabs(links.filter(link => link?.url), windowId, { index });
    if (activate && tabs[0]) {
        await browser.tabs.update(tabs[0].id, { active: true });
        await browser.windows.update(windowId, { focused: true });
    }
    return tabs;
}

/**
 * @param {BNode[]} bookmarks
 * @param {WindowId} windowId
 * @param {{ discarded?: boolean, index?: number }} options
 * @returns {Promise<Tab[]>}
 */
async function openBookmarkTabs(bookmarks, windowId, { discarded = false, index } = {}) {
    const window = await browser.windows.get(windowId);
    const protoTabs = bookmarks.map(({ title, url }, i) => ({
        discarded, windowId, url,
        ...(index >= 0 ? { index: index + i } : {}),
        ...StashProp.Tab.parse(title),
    }));
    await StashProp.Tab.preOpen(protoTabs, window);
    const tabs = [];
    for (const protoTab of protoTabs) {
        const tab = await Action.openTab(StashProp.Tab.scrub(protoTab)).catch(e => console.warn('Mirror: cannot open', protoTab.url, e));
        if (tab)
            tabs.push(tab);
    }
    if (tabs.length === protoTabs.length)
        StashProp.Tab.postOpen(tabs, protoTabs);
    return tabs;
}

/**
 * @returns {Promise<{ id: WindowId, givenName: string }[]>}
 */
async function getOpenWindowNames() {
    const windows = await browser.windows.getAll();
    return Promise.all(windows.map(async ({ id }) => ({ id, givenName: await Name.load(id) })));
}

/**
 * Ids the manager page needs to read the saved windows.
 * @returns {Promise<{ rootId: BNodeId, deviceFolderId: BNodeId }>}
 */
export async function getFolderIds() {
    const deviceFolderId = await getDeviceFolderId();
    const { parentId: rootId } = await getNode(deviceFolderId);
    return { rootId, deviceFolderId };
}

/**
 * The lsid of each open mirrored window.
 * @returns {Object<WindowId, string>}
 */
export function getOpenLsids() {
    return Object.fromEntries([...mirroredWindows].map(([windowId, { lsid }]) => [windowId, lsid]));
}
