/*
History module - Safety nets for saved windows, kept on this device only (not synced).

- Versions: before a saved window's folder is rewritten, its previous tabs are kept as a snapshot when enough time has
  passed since the last one, or right away when many tabs are about to disappear (a crash, "close other tabs", a bad sync).
- Recently deleted: a saved window deleted from the manager is kept here and can be restored.

Stored in local storage under keys starting with "ls:", which `Storage.init()` leaves alone.
*/

/** @import { BNodeId, BNode } from '../types.js' */

/**
 * @typedef BookmarkData
 * @property {string} title - Raw bookmark title (including any property annotation)
 * @property {string} [url] - Absent for folders and separators
 * @property {BookmarkData[]} [children]
 */
/**
 * @typedef Version
 * @property {number} time
 * @property {string} name
 * @property {BookmarkData[]} tabs
 */
/**
 * @typedef DeletedWindow
 * @property {string} id
 * @property {number} time
 * @property {string} name
 * @property {string} title - Folder title, including annotation
 * @property {string} device - Title of the device folder it was in
 * @property {BookmarkData[]} children
 */

export const PREFIX = 'ls:';
const VERSIONS_PREFIX = `${PREFIX}v:`;
const TRASH_KEY = `${PREFIX}trash`;
const CLOSED_KEY = `${PREFIX}closed`;

const MAX_VERSIONS = 25;
const MAX_TRASH = 50;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const VERSION_GAP_MS = 15 * 60 * 1000; // At most one routine snapshot per 15 minutes
const BIG_DROP_COUNT = 3; // Snapshot right away if at least this many tabs...
const BIG_DROP_SHARE = .3; // ...and at least this share of tabs are about to go

/**
 * @param {BNode} node
 * @returns {BookmarkData}
 */
export function toData(node) {
    const data = { title: node.title };
    if (node.url)
        data.url = node.url;
    if (node.children)
        data.children = node.children.map(toData);
    return data;
}

// ─── Versions ───────────────────────────────────────────────────────────────

/**
 * Called before a saved window's folder is rewritten. Keep its current contents as a version if it's due.
 * @param {string} lsid
 * @param {string} name
 * @param {BNodeId} folderId
 * @param {number} newCount - How many tabs the folder is about to hold
 */
export async function beforeWrite(lsid, name, folderId, newCount) {
    const children = await browser.bookmarks.getChildren(folderId).catch(() => []);
    const tabs = children.filter(node => node.url).map(toData);
    if (!tabs.length)
        return;
    const versions = await getVersions(lsid);
    const last = versions[0];
    if (last && sameTabs(last.tabs, tabs))
        return;
    const dropped = tabs.length - newCount;
    const bigDrop = dropped >= BIG_DROP_COUNT && dropped / tabs.length >= BIG_DROP_SHARE;
    if (!bigDrop && last && Date.now() - last.time < VERSION_GAP_MS)
        return;
    await saveVersions(lsid, [{ time: Date.now(), name, tabs }, ...versions]);
}

/**
 * @param {string} lsid
 * @returns {Promise<Version[]>} Newest first
 */
export async function getVersions(lsid) {
    const key = VERSIONS_PREFIX + lsid;
    const versions = (await browser.storage.local.get(key))[key];
    return Array.isArray(versions) ? versions.filter(v => Date.now() - v.time < KEEP_MS) : [];
}

/**
 * @param {string} lsid
 * @param {Version[]} versions
 */
async function saveVersions(lsid, versions) {
    await browser.storage.local.set({ [VERSIONS_PREFIX + lsid]: versions.slice(0, MAX_VERSIONS) });
}

/**
 * @param {BookmarkData[]} a
 * @param {BookmarkData[]} b
 * @returns {boolean}
 */
const sameTabs = (a, b) => a.length === b.length && a.every((tab, i) => tab.url === b[i].url && tab.title === b[i].title);

// ─── Recently deleted ───────────────────────────────────────────────────────

/**
 * Keep a copy of a saved window's folder, then delete the folder.
 * @param {BNodeId} folderId
 * @param {string} name
 */
export async function deleteFolder(folderId, name) {
    const [tree] = await browser.bookmarks.getSubTree(folderId);
    const [device] = await browser.bookmarks.get(tree.parentId).catch(() => [{ title: '' }]);
    /** @type {DeletedWindow} */
    const entry = { id: crypto.randomUUID(), time: Date.now(), name, title: tree.title, device: device.title, children: (tree.children ?? []).map(toData) };
    await saveTrash([entry, ...await getTrash()]);
    await browser.bookmarks.removeTree(folderId);
}

/**
 * @returns {Promise<DeletedWindow[]>} Newest first
 */
export async function getTrash() {
    const trash = (await browser.storage.local.get(TRASH_KEY))[TRASH_KEY];
    return Array.isArray(trash) ? trash.filter(entry => Date.now() - entry.time < KEEP_MS) : [];
}

/**
 * @param {DeletedWindow[]} trash
 */
async function saveTrash(trash) {
    await browser.storage.local.set({ [TRASH_KEY]: trash.slice(0, MAX_TRASH) });
}

/**
 * Take an entry out of the trash.
 * @param {string} id
 * @returns {Promise<DeletedWindow?>}
 */
export async function takeFromTrash(id) {
    const trash = await getTrash();
    const entry = trash.find(e => e.id === id) ?? null;
    if (entry)
        await saveTrash(trash.filter(e => e !== entry));
    return entry;
}

/**
 * @param {string} [id] - Omit to empty the trash
 */
export async function removeFromTrash(id) {
    await saveTrash(id ? (await getTrash()).filter(e => e.id !== id) : []);
}

/**
 * Recreate bookmarks under a folder.
 * @param {BookmarkData[]} children
 * @param {BNodeId} parentId
 */
export async function createBookmarks(children, parentId) {
    for (const child of children) {
        if (child.url) {
            await browser.bookmarks.create({ parentId, title: child.title, url: child.url })
                .catch(e => console.warn(`History: cannot bookmark ${child.url}`, e));
        } else if (child.children) {
            const folder = await browser.bookmarks.create({ parentId, title: child.title });
            await createBookmarks(child.children, folder.id);
        }
    }
}

// ─── When saved windows were closed (for expiring unused ones) ──────────────

/** @returns {Promise<Object<string, number>>} lsid → time it was closed */
export async function getClosedTimes() {
    const times = (await browser.storage.local.get(CLOSED_KEY))[CLOSED_KEY];
    return times && typeof times === 'object' ? times : {};
}

/** @param {Object<string, number>} times */
export async function setClosedTimes(times) {
    await browser.storage.local.set({ [CLOSED_KEY]: times });
}

/** @param {string} lsid */
export async function markClosed(lsid) {
    if (!lsid) return;
    const times = await getClosedTimes();
    times[lsid] = Date.now();
    await setClosedTimes(times);
}

/** @param {string?} lsid */
export async function forgetClosed(lsid) {
    if (!lsid) return;
    const times = await getClosedTimes();
    if (lsid in times) {
        delete times[lsid];
        await setClosedTimes(times);
    }
}
