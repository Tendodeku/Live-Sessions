import * as Action from './action.js';
import * as Auto from './action.auto.js';
import * as Chrome from './chrome.js';
import * as Mirror from './mirror.js';
import * as History from './history.js';
import * as LsMenu from './ls.menu.js';
import * as Stash from './stash.js';
import * as Winfo from './winfo.js';
import completeUpdate from './update.js';

import * as Storage from '../storage.js';
import { clampDays } from '../sessions.js';
import * as Name from '../name.js';

/** @import { WindowId, BNode, WInfo, PopupInitMessage, ActionRequest, StashFolder, ChromeComponentName, ExtensionId, UpdateSource } from '../types.js' */

browser.runtime.onMessage.addListener(request => onMessage(INTERNAL, request));
browser.runtime.onMessageExternal.addListener((request, sender) => onMessage(EXTERNAL, request, sender));

/**
 * @listens browser.runtime.onMessage
 * @listens browser.runtime.onMessageExternal
 * @param {Object<string, Function>} fnCollection
 * @param {Object} request
 * @param {Object} [sender]
 * @returns {Promise<any>}
 */
function onMessage(fnCollection, request, sender) {
    /** @type {Function?} */
    const fn = fnCollection[request.type];
    if (!fn)
        return new Error(`Missing or unrecognised message/request type: ${request.type}`);
    const result = fn(request, sender);
    if (fnCollection === INTERNAL && changesWindows(request.type))
        Promise.resolve(result).finally(announceChange);
    return result;
}

/** Requests that only read: no need to tell open views to refresh. */
const READ_ONLY = new Set(['mirrorInfo', 'historyTrash', 'historyClosedTimes', 'historyVersions', 'help', 'settings', 'openManager', 'menuPrompt', 'backupExport', 'warn']);
/** @param {string} type @returns {boolean} */
const changesWindows = type => !READ_ONLY.has(type) && /^(mirror|loose|history|panel|update|action|backup|managerNewWindow)/.test(type);

let announceTimer = 0;
/** Tell every open sidebar, toolbar panel and full page that something changed, so they all stay current. */
function announceChange() {
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => browser.runtime.sendMessage({ type: 'lsChanged' }).catch(() => {}), 100);
}

/**
 * @listens browser.runtime.onMessage
 * @type {Object<string, Function>}
 */
const INTERNAL = {

    /**
     * @see /popup/request.js#debug
     */
    async debug() {
        const modules = {
            Action,
            Auto,
            Chrome,
            Menu: LsMenu,
            Mirror,
            History,
            Name,
            Stash,
            StashCore: await import('./stash.core.js'),
            Storage,
            Winfo,
        };
        console.log(`Debug mode on - Exposing: ${Object.keys(modules).join(', ')}`);
        Object.assign(globalThis, modules);
    },

    /**
     * @returns {Promise<PopupInitMessage>}
     * @see /popup/request.js#popup
     */
    async popup() {
        /** @type {[Window[], PopupInitMessage['config']]} */
        let [windows, config] = await Promise.all([
            browser.windows.getAll({ populate: true }),
            Storage.getPopupConfig(),
        ]);
        windows = Stash.Main?.nowStashing.excludeFrom(windows) ?? windows; // Exclude windows currently being stashed
        const winfoProps = [
            'focused',
            'givenName',
            'incognito',
            'lastFocused',
            'minimized',
            'tabCount',
            'type',
            config.set_title_preface ? 'titleSansName' : 'title',
        ];
        const winfos = await Winfo.getAll(winfoProps, windows);
        return { ...Winfo.arrange(winfos), config };
    },

    /**
     * @returns {Promise<StashFolder[]>}
     * @see /popup/request.js#popupStashItems
     */
    async popupStashItems() {
        // Can assume Stash module loaded
        let folders = await (new Stash.Main.FolderList()).populate(await Stash.Main.homeId);
        folders = Stash.Main.nowUnstashing.excludeFrom(folders); // Exclude folders currently being unstashed
        return folders;
    },

    /**
     * @param {Object} request
     * @param {BNode[]} request.folders
     * @returns {Promise<StashFolder[]>}
     * @see /popup/request.js#popupStashSizes
     */
    async popupStashSizes({ folders }) {
        // Can assume Stash module loaded
        const folderList = await (new Stash.Main.FolderList()).populate(folders);
        return folderList.countBookmarks();
    },

    /**
     * @param {ActionRequest} request
     * @see /popup/request.js#action
     */
    action(request) {
        if (request.folderId) {
            // Can assume Stash module loaded
            if (request.action === 'send')
                return Stash.Main.stashSelectedTabs(request.folderId, request.remove);
            if (request.action === 'stash')
                return Stash.Main.unstashNode(request.folderId, request.remove);
        }
        if (request.action === 'stash')
            return stashWindow(request);
        return Action.execute(request);
    },

    /**
     * @param {Object} request
     * @param {UpdateSource} [request.source='system']
     * @param {string} [request.name]
     * @param {WindowId} [request.windowId]
     * @see /page/options.js#onFieldChanged
     * @see /popup/request.js#updateByUser
     */
    async update({ source = 'system', name, windowId }) {
        Auto.switchList.reset();
        // Explicity update a single window
        if (windowId && name)
            return completeUpdate([[windowId, name]], source);
        // Update all windows
        const winfos = await Winfo.getAll(['givenName']);
        const nameMap = (new Name.NameMap()).populate(winfos);
        completeUpdate(nameMap, source);
    },

    /**
     * @param {Object} request
     * @param {ChromeComponentName} request.component
     * @see /page/options.js#onFieldChanged
     */
    clear: ({ component }) => Chrome.clear(component),

    /**
     * @param {Object} request
     * @param {boolean} request.enabled
     * @see /page/options.js#onFieldChanged
     */
    async discardMinimized({ enabled }) {
        if (enabled) {
            for (const { id, minimized } of await Winfo.getAll(['minimized']))
                if (minimized)
                    Auto.discardWindow.schedule(id);
        } else {
            for (const { name } of await browser.alarms.getAll())
                if (name.startsWith('discardWindow'))
                    browser.alarms.clear(name);
        }
    },

    /**
     * @see /page/options.js#onFieldChanged
     */
    async stashInit() {
        const settings = await Storage.getDict(['enable_stash', 'stash_home_root_id', 'stash_home_folder_title']);
        await Stash.init(settings);
        Stash.Menu.init();
    },

    /**
     * @param {Object} request
     * @param {string} [request.hash]
     * @see /page/options.js#onFormClicked
     * @see /popup/request.js#help
     */
    help: ({ hash }) => Action.openHelp(hash),

    /** Open Settings in the current window. */
    settings: () => Action.openSettings(),

    /**
     * @see /popup/request.js#showWarningBadge
     */
    warn: Chrome.showWarningBadge,

    // Manager page (see /manager/manager.js)

    /** @returns {Promise<{ rootId: BNodeId, deviceFolderId: BNodeId, openLsids: Object<WindowId, string> }>} */
    async mirrorInfo() {
        return { ...await Mirror.getFolderIds(), openLsids: Mirror.getOpenLsids() };
    },

    /** @param {{ folderIds: BNodeId[] }} request */
    mirrorReopen: ({ folderIds }) => Mirror.reopen(folderIds),

    /** @param {{ bookmarkIds: BNodeId[], windowId: WindowId, index?: number, activate?: boolean }} request */
    mirrorOpenBookmarks: async ({ bookmarkIds, windowId, index, activate }) =>
        (await Mirror.openBookmarks(bookmarkIds, windowId, index, activate)).length,

    /** Open the manager as a full page. */
    openManager: () => Action.openManager(),

    /** @param {{ windowId: WindowId }} request */
    mirrorStash: ({ windowId, until, note }) => Mirror.stash(windowId, { until, note }),

    /** @param {{ folderIds?: BNodeId[], windowId?: WindowId, name?: string }} request */
    mirrorOpenCopy: ({ folderIds, windowId, bookmarks, name }) => Mirror.openCopy({ folderIds, windowId, bookmarks }, name),

    /** @param {{ folderId: BNodeId, name: string }} request */
    mirrorAdopt: async ({ folderId, name }) => { await Mirror.adopt(folderId, name); },

    /** @param {{ folderId: BNodeId, stashed: boolean }} request */
    mirrorSetStashed: ({ folderId, stashed, until, note }) => Mirror.setStashed(folderId, stashed, { until, note }),

    /** @param {{ folderId: BNodeId, until?: number, note?: string, clearWoke?: boolean }} request */
    mirrorSetStashInfo: ({ folderId, until, note, clearWoke }) => Mirror.setStashInfo(folderId, { until, note, clearWoke }),
    /** Make a window a stash window (back to Stashed whenever closed) or an ordinary one. */
    mirrorSetKeepStashed: ({ folderId, keep }) => Mirror.setKeepStashed(folderId, keep),

    /** When each closed window was closed, and after how many days unused ones expire. */
    async historyClosedTimes() {
        const [times, days, stashDays, loose, binDays] = await Promise.all([History.getClosedTimes(), Storage.getValue('closed_expire_days'), Storage.getValue('stashed_expire_days'), History.getLoose(), Storage.getValue('trash_keep_days')]);
        return { times, days: clampDays(days, 14), stashDays: clampDays(stashDays, 0), loose, binDays: clampDays(binDays, 30) };
    },

    /** Unnamed closed windows (kept in local storage, not bookmarks). @param {{ id: string }} request */
    looseOpen: ({ id }) => Mirror.openLoose(id),
    /** @param {{ id: string, name: string, stashed?: boolean, until?: number, note?: string }} request */
    looseKeep: ({ id, name, stashed, until, note }) => Mirror.keepLoose(id, name, { stashed, until, note }).then(() => {}),
    /** @param {{ id: string }} request */
    looseDelete: ({ id }) => History.looseToTrash(id),

    /**
     * Name given in the right-click menu's name window (page/prompt.html).
     * @param {{ request: import('./ls.menu.js').PromptRequest, name: string }} request
     */
    menuPrompt: ({ request, name }) => LsMenu.finishPrompt(request, name),

    // Versions, Recycle bin, merging, tidying, backup

    /** @param {{ lsid: string }} request */
    historyVersions: ({ lsid }) => History.getVersions(lsid),

    /** @param {{ lsid: string, time: number, mode: 'copy' | 'replace' | 'add' }} request */
    historyRestoreVersion: ({ lsid, time, mode }) => Mirror.restoreVersion(lsid, time, mode),

    historyTrash: () => History.getTrash(),

    /** @param {{ id: string }} request */
    historyRestoreDeleted: async ({ id }) => { await Mirror.restoreDeleted(id); },

    /** @param {{ id?: string }} request - Omit id to empty the Recycle bin */
    historyForget: ({ id }) => History.removeFromTrash(id),

    /** @param {{ folderId: BNodeId }} request */
    mirrorDelete: ({ folderId }) => Mirror.deleteSaved(folderId),
    /** Open kept tabs (from a closed unnamed window), keeping each tab's container. */
    mirrorOpenLinks: ({ links, windowId, index, activate }) => Mirror.openLinks(links, windowId, index, activate).then(tabs => tabs.length),
    /** Another computer folder is really this computer's: merge it in. */
    mirrorMergeDevice: ({ folderId }) => Mirror.adoptDeviceFolder(folderId),

    /** @param {{ sourceFolderId: BNodeId, windowId?: WindowId, folderId?: BNodeId }} request */
    mirrorMerge: ({ sourceFolderId, windowId, folderId }) => Mirror.mergeFrom(sourceFolderId, { windowId, folderId }),

    /** @param {{ windowId?: WindowId, folderId?: BNodeId }} request */
    mirrorRemoveDuplicates: ({ windowId, folderId }) => Mirror.removeDuplicates({ windowId, folderId }),

    // Toolbar panel (the manager in compact mode, /popup/panel.html)

    /** @param {{ windowId: WindowId, name: string }} request */
    panelSetName: ({ windowId, name }) => LsMenu.setName(windowId, Name.validify(name ?? '')),

    /** @param {{ folderId: BNodeId, tabIds: number[] }} request */
    panelSaveToFolder: ({ folderId, tabIds, links, index }) => Mirror.saveToFolder(folderId, { tabIds, links, index }),

    /** @param {{ sources: import('./mirror.js').WindowRef[], target: import('./mirror.js').WindowRef }} request */
    mirrorMergeWindows: ({ sources, target }) => Mirror.mergeWindows(sources, target),

    backupExport: () => Mirror.exportBackup(),

    /** @param {{ backup: Object }} request */
    backupImport: ({ backup }) => Mirror.importBackup(backup),

    /**
     * Create a window from the manager, optionally named, optionally taking tabs and saved tabs with it.
     * @param {{ name?: string, incognito?: boolean, tabIds?: number[], bookmarkIds?: BNodeId[] }} request
     * @returns {Promise<WindowId>}
     */
    async managerNewWindow({ name, incognito = false, tabIds = [], bookmarkIds = [] }) {
        const window = await Action.createWindow({ name, incognito });
        const blankTabId = window.tabs?.[0]?.id;
        let moved = 0;
        if (tabIds.length)
            moved += (await browser.tabs.move(tabIds, { windowId: window.id, index: -1 }).catch(() => [])).length ?? 0;
        if (bookmarkIds.length)
            moved += (await Mirror.openBookmarks(bookmarkIds, window.id)).length;
        if (moved && blankTabId)
            await browser.tabs.remove(blankTabId).catch(() => {});
        return window.id;
    },

}

/**
 * @listens browser.runtime.onMessageExternal
 * @type {Object<string, Function>}
 */
const EXTERNAL = {

    /**
     * Return winfos with the specified `properties`.
     * If `windowIds` given, return only the winfos for them.
     * @param {Object} request
     * @param {string[]} request.properties
     * @param {WindowId[]} [request.windowIds]
     * @returns {Promise<WInfo[] | Error>}
     */
    async info(request) {
        const { properties } = request;
        if (!Array.isArray(properties))
            throw new Error('`properties` array is required');

        const { windowIds } = request;
        if (windowIds && !windowIds.every?.(Number.isInteger))
            throw new Error('`windowIds` must be an array of integers');

        const bareWinfos = windowIds?.map(id => ({ id }));
        return Winfo.getAll(properties, bareWinfos);
    },

    /**
     * @param {Object} request
     * @param {string[]} request.properties
     * @param {Object} sender
     * @param {ExtensionId} sender.id
     */
    async subscribe({ properties }, sender) {
        if (!Array.isArray(properties))
            throw new Error('`properties` array is required');

        const extensionId = sender.id;
        const _subscriptions = await Storage.getValue('_subscriptions');
        properties = [...new Set(properties)];

        // Currently we only support 'name' property
        const unsupported = properties.find(prop => prop !== 'name');
        if (unsupported !== undefined)
            throw new Error(`Unsupported property: ${unsupported}`);

        if (properties.length)
            _subscriptions[extensionId] = properties;
        else
            delete _subscriptions[extensionId]; // Empty array means unsubscribe; remove from SubscriptionDict

        Storage.set({ _subscriptions });
        return true;
    },

}

/**
 * Stash from the toolbar panel. A named (or newly named) window is stashed the Live Sessions way: closed and kept under
 * "Stashed" in the manager. Otherwise fall back to Winger's stash folder, if enabled.
 * @param {ActionRequest} request
 */
async function stashWindow({ windowId, name, remove }) {
    const window = await browser.windows.get(windowId).catch(() => null);
    if (window && !window.incognito && remove !== false) {
        let givenName = await Name.load(windowId);
        if (!givenName && name) {
            givenName = name;
            await Name.save(windowId, name);
            completeUpdate([[windowId, name]], 'user');
        }
        if (givenName)
            return Mirror.stash(windowId);
    }
    return Stash.Main?.stashWindow(windowId, name, remove);
}
