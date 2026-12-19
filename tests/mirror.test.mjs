// Tests for background/mirror.js against a fake `browser` API.
// Run: node tests/mirror.test.mjs   (takes ~30s because it waits through real startup/debounce timers)

import assert from 'node:assert/strict';

globalThis.HTMLInputElement ??= class {}; // name.js checks for it

// ─── Fake browser ───────────────────────────────────────────────────────────

const ev = () => {
    const fns = [];
    return { addListener: fn => fns.push(fn), fire: (...args) => fns.forEach(fn => fn(...args)) };
};

const B = { nodes: new Map(), nextId: 1 };
function bmInit() {
    B.nodes.clear();
    for (const id of ['root________', 'toolbar_____', 'menu________', 'unfiled_____'])
        B.nodes.set(id, { id, type: 'folder', title: id, parentId: id === 'root________' ? undefined : 'root________' });
}
const kids = parentId => [...B.nodes.values()].filter(n => n.parentId === parentId).sort((a, b) => a.index - b.index);
const reindex = parentId => kids(parentId).forEach((n, i) => n.index = i);
const copy = n => n && { ...n };
const insertAt = (node, parentId, index) => {
    const list = kids(parentId).filter(n => n.id !== node.id);
    index = index == null || index > list.length ? list.length : index;
    list.splice(index, 0, node);
    node.parentId = parentId;
    list.forEach((n, i) => n.index = i);
};
const bookmarks = {
    get: async id => { const n = B.nodes.get(id); if (!n) throw new Error('not found'); return [copy(n)]; },
    getChildren: async id => { if (!B.nodes.has(id)) throw new Error('not found'); return kids(id).map(copy); },
    create: async ({ parentId, index, title = '', url, type }) => {
        if (!B.nodes.has(parentId)) throw new Error('no parent');
        const node = { id: `bm${B.nextId++}`, title, type: type ?? (url ? 'bookmark' : 'folder') };
        if (url) node.url = url;
        B.nodes.set(node.id, node);
        insertAt(node, parentId, index);
        return copy(node);
    },
    update: async (id, { title, url }) => { const n = B.nodes.get(id); if (title !== undefined) n.title = title; if (url) n.url = url; return copy(n); },
    move: async (id, { parentId, index }) => { const n = B.nodes.get(id); const old = n.parentId; insertAt(n, parentId ?? old, index); reindex(old); return copy(n); },
    remove: async id => { const n = B.nodes.get(id); if (kids(id).length) throw new Error('not empty'); B.nodes.delete(id); reindex(n.parentId); },
    getSubTree: async id => { const tree = x => { const n = copy(B.nodes.get(x)); if (n.type === 'folder') n.children = kids(x).map(c => tree(c.id)); return n; }; return [tree(id)]; },
    search: async ({ title }) => [...B.nodes.values()].filter(n => n.title === title).map(copy),
    removeTree: async id => { const n = B.nodes.get(id); const del = x => { kids(x).forEach(c => del(c.id)); B.nodes.delete(x); }; del(id); reindex(n.parentId); },
};

const W = { windows: new Map(), values: new Map(), nextTab: 1, nextWindow: 100, focused: null };
const addWindow = ({ id, incognito = false, name, lsid, urls }) => {
    W.windows.set(id, { id, incognito, type: 'normal', tabs: [] });
    const vals = {};
    if (name) vals.givenName = name;
    if (lsid) vals.lsId = lsid;
    W.values.set(id, vals);
    for (const url of urls) addTab(id, url, false);
};
const addTab = (windowId, url, fire = true) => {
    const w = W.windows.get(windowId);
    const tab = { id: W.nextTab++, windowId, url, title: `T:${url}`, active: false, index: w.tabs.length, mutedInfo: { muted: false }, pinned: false, groupId: -1 };
    w.tabs.push(tab);
    if (fire) browser.tabs.onCreated.fire(tab);
    return tab;
};
const reidx = w => w.tabs.forEach((t, i) => t.index = i);

globalThis.browser = {
    bookmarks,
    windows: {
        get: async (id, opts) => { const w = W.windows.get(id); if (!w) throw new Error('no window'); return { ...w, tabs: opts?.populate ? w.tabs.map(t => ({ ...t })) : undefined }; },
        getAll: async () => [...W.windows.values()].map(w => ({ ...w, title: `${w.tabs[0]?.title ?? ''} — Mozilla Firefox` })),
        create: async () => {
            const id = W.nextWindow++;
            addWindow({ id, urls: ['about:newtab'] });
            const w = W.windows.get(id);
            browser.windows.onCreated.fire({ id });
            return { ...w, tabs: w.tabs.map(t => ({ ...t })) };
        },
        update: async (id, info) => { W.focused = info.focused ? id : W.focused; return { id }; },
        remove: async id => { if (!W.windows.has(id)) throw new Error('no window'); closeWindow(id); },
        onCreated: ev(), onRemoved: ev(),
    },
    tabs: {
        onCreated: ev(), onRemoved: ev(), onUpdated: ev(), onMoved: ev(), onAttached: ev(), onDetached: ev(),
        create: async ({ windowId, url, index, pinned = false }) => {
            const w = W.windows.get(windowId);
            const tab = { id: W.nextTab++, windowId, url, title: `T:${url}`, active: false, mutedInfo: { muted: false }, pinned, groupId: -1 };
            w.tabs.splice(index >= 0 ? index : w.tabs.length, 0, tab); reidx(w);
            browser.tabs.onCreated.fire(tab);
            return { ...tab };
        },
        remove: async ids => {
            for (const id of [].concat(ids)) for (const w of W.windows.values()) {
                const i = w.tabs.findIndex(t => t.id === id);
                if (i !== -1) { w.tabs.splice(i, 1); reidx(w); browser.tabs.onRemoved.fire(id, { windowId: w.id, isWindowClosing: false }); }
            }
        },
        update: async (id, info) => ({ id, ...info }),
        query: async ({ windowId, pinned }) => (W.windows.get(windowId)?.tabs ?? []).filter(t => pinned === undefined || t.pinned === pinned).map(t => ({ ...t })),
        move: async (ids, { windowId, index }) => {
            const moved = [];
            for (const id of [].concat(ids)) for (const w of W.windows.values()) {
                const i = w.tabs.findIndex(t => t.id === id);
                if (i === -1) continue;
                const [tab] = w.tabs.splice(i, 1); reidx(w);
                const to = W.windows.get(windowId); tab.windowId = windowId;
                to.tabs.splice(index >= 0 ? index : to.tabs.length, 0, tab); reidx(to);
                moved.push({ ...tab });
                break;
            }
            return moved;
        },
        get: async id => { for (const w of W.windows.values()) { const t = w.tabs.find(t => t.id === id); if (t) return { ...t }; } throw new Error('no tab'); },
    },
    sessions: {
        getWindowValue: async (id, k) => W.values.get(id)?.[k],
        setWindowValue: async (id, k, v) => { W.values.get(id)[k] = v; },
        removeWindowValue: async (id, k) => { delete W.values.get(id)[k]; },
    },
    storage: (() => {
        const area = () => {
            const d = {};
            return {
                d,
                get: async keys => {
                    if (!keys) return { ...d };
                    if (typeof keys === 'string') keys = [keys];
                    if (Array.isArray(keys)) return Object.fromEntries(keys.filter(k => k in d).map(k => [k, d[k]]));
                    return Object.fromEntries(Object.entries(keys).map(([k, def]) => [k, k in d ? d[k] : def]));
                },
                remove: async keys => { for (const k of [].concat(keys)) delete d[k]; },
                set: async obj => {
                    const changes = {};
                    for (const [k, v] of Object.entries(obj)) { changes[k] = { oldValue: d[k], newValue: v }; d[k] = v; }
                    return changes;
                },
            };
        };
        const local = area(), session = area(), onChanged = ev();
        const wrap = (a, name) => ({ ...a, set: async obj => { const c = await a.set(obj); browser.storage.onChanged.fire(c, name); } }); // The current listeners (tests swap them on restart)
        return { local: wrap(local, 'local'), session: wrap(session, 'session'), onChanged, _local: local };
    })(),
    runtime: { getPlatformInfo: async () => ({ os: 'win' }), getURL: p => `moz-extension://x/${p}`, getManifest: () => ({ name: 'Live Sessions' }), sendMessage: async () => true },
    commands: { getAll: async () => [{ shortcut: 'F1' }] },
    browserAction: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {}, setTitle: async () => {} },
};

// ─── Helpers ────────────────────────────────────────────────────────────────

const sleep = ms => new Promise(r => setTimeout(r, ms));
const SETTLE = 4500, DEBOUNCE = 1600;
const root = () => kids('unfiled_____').find(n => n.title === 'Live Sessions');
const device = () => kids(root().id)[0];
const windowFolders = () => kids(device().id);
const folderNamed = name => windowFolders().find(f => f.title.startsWith(`${name} {`));
const urlsIn = folder => kids(folder.id).map(n => n.url);
const closeWindow = id => {
    const w = W.windows.get(id);
    for (const t of [...w.tabs]) browser.tabs.onRemoved.fire(t.id, { windowId: id, isWindowClosing: true });
    W.windows.delete(id);
    browser.windows.onRemoved.fire(id);
};

let passed = 0;
const test = async (name, fn) => { await fn(); passed++; console.log(`  ✓ ${name}`); };

// ─── Tests ──────────────────────────────────────────────────────────────────

bmInit();
const outside = await bookmarks.create({ parentId: 'toolbar_____', title: 'My own bookmark', url: 'https://keep.me/' });

addWindow({ id: 1, name: 'School', urls: ['https://a.com/', 'https://b.com/', 'about:newtab'] });
addWindow({ id: 2, urls: ['https://unnamed.com/'] });
addWindow({ id: 3, name: 'Secret', incognito: true, urls: ['https://private.com/'] });

const Mirror = await import('../background/mirror.js');
Mirror.init();

await test('nothing is written before startup settles', async () => {
    await sleep(1000);
    assert.equal(root(), undefined);
});

await sleep(SETTLE);

await test('named window mirrored to Live Sessions/<device>/<name>', async () => {
    assert.ok(root(), 'root folder exists');
    assert.match(device().title, /^Windows \(\w{4}\)$/);
    assert.equal(windowFolders().length, 1, 'only the named, non-private window');
    const f = folderNamed('School');
    assert.deepEqual(urlsIn(f), ['https://a.com/', 'https://b.com/'], 'new-tab page skipped');
    assert.match(f.title, /^School \{"lsid":"\w+"\}$/);
    assert.equal(f.title.match(/"lsid":"(\w+)"/)[1], W.values.get(1).lsId, 'folder carries window lsid');
});

await test('tab added, moved, navigated -> folder follows', async () => {
    addTab(1, 'https://c.com/');
    const w = W.windows.get(1);
    w.tabs.unshift(w.tabs.pop()); reidx(w); // move c to front
    browser.tabs.onMoved.fire(w.tabs[0].id, { windowId: 1 });
    w.tabs[1].url = 'https://a2.com/';
    browser.tabs.onUpdated.fire(w.tabs[1].id, { url: w.tabs[1].url }, w.tabs[1]);
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(folderNamed('School')), ['https://c.com/', 'https://a2.com/', 'https://b.com/', ]);
});

await test('tab closed normally -> removed from folder', async () => {
    const w = W.windows.get(1);
    const [t] = w.tabs.splice(2, 1); reidx(w); // close b
    browser.tabs.onRemoved.fire(t.id, { windowId: 1, isWindowClosing: false });
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(folderNamed('School')), ['https://c.com/', 'https://a2.com/']);
});

await test('rename keeps the same folder', async () => {
    const before = folderNamed('School').id;
    W.values.get(1).givenName = 'School 2026';
    await Mirror.onNamesUpdated([[1, 'School 2026']]);
    await sleep(300);
    const f = folderNamed('School 2026');
    assert.equal(f.id, before);
    assert.equal(windowFolders().length, 1);
});

await test('closing a window keeps its folder contents (trap 1)', async () => {
    const id = folderNamed('School 2026').id;
    closeWindow(1);
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(B.nodes.get(id)), ['https://c.com/', 'https://a2.com/']);
});

const schoolLsid = W.values.get(1)?.lsId ?? folderNamed('School 2026').title.match(/"lsid":"(\w+)"/)[1];

await test('naming a window creates a folder; two same names get separate folders (trap 4)', async () => {
    addWindow({ id: 4, name: 'Work', urls: ['https://w1.com/'] });
    addWindow({ id: 5, name: 'Work 2', urls: ['https://w2.com/'] });
    await Mirror.onNamesUpdated([[4, 'Work'], [5, 'Work 2']]);
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(folderNamed('Work')), ['https://w1.com/']);
    assert.deepEqual(urlsIn(folderNamed('Work 2')), ['https://w2.com/']);
});

await test('unnaming deletes the folder (D2)', async () => {
    W.values.get(5).givenName = '';
    await Mirror.onNamesUpdated([[4, 'Work'], [5, '']]);
    await sleep(300);
    assert.equal(folderNamed('Work 2'), undefined);
    assert.equal(W.values.get(5).lsId, undefined);
    assert.ok(folderNamed('Work'));
});

await test('private window is never mirrored (trap 6)', async () => {
    assert.ok(!windowFolders().some(f => f.title.startsWith('Secret')));
});

await test('bookmarks outside Live Sessions untouched (trap 5)', async () => {
    assert.deepEqual(B.nodes.get(outside.id), { ...outside, index: 0 });
});

// ── Simulated restart: new module instance, Firefox restores School with its lsid, tabs arrive gradually ──
console.log('  … simulating Firefox restart');
const schoolFolderId = folderNamed('School 2026').id;
for (const k of Object.keys(browser.tabs)) if (k.startsWith('on')) browser.tabs[k] = ev();
browser.windows.onCreated = ev(); browser.windows.onRemoved = ev();
browser.storage.onChanged = ev();
W.windows.clear();

const Mirror2 = await import('../background/mirror.js?restart');
Mirror2.init();
addWindow({ id: 10, name: 'School 2026', lsid: schoolLsid, urls: ['https://c.com/'] }); // half restored
browser.windows.onCreated.fire({ id: 10 });

await test('half-restored window does not overwrite its folder during startup (trap 2)', async () => {
    await sleep(2000);
    assert.deepEqual(urlsIn(B.nodes.get(schoolFolderId)), ['https://c.com/', 'https://a2.com/']);
    addTab(10, 'https://a2.com/'); // rest of restore arrives
});

await sleep(SETTLE);

await test('restored window reconnects to the same folder (R4)', async () => {
    addTab(10, 'https://new-after-restart.com/');
    await sleep(DEBOUNCE);
    assert.equal(windowFolders().filter(f => f.title.startsWith('School 2026')).length, 1);
    assert.deepEqual(urlsIn(B.nodes.get(schoolFolderId)), ['https://c.com/', 'https://a2.com/', 'https://new-after-restart.com/']);
});

await test('two open windows with the same lsid get separate folders (trap 4)', async () => {
    addWindow({ id: 11, name: 'School 2026 2', lsid: schoolLsid, urls: ['https://dup.com/'] });
    await Mirror2.onNamesUpdated([[11, 'School 2026 2']]);
    await sleep(DEBOUNCE);
    assert.notEqual(W.values.get(11).lsId, schoolLsid);
    assert.deepEqual(urlsIn(folderNamed('School 2026 2')), ['https://dup.com/']);
    assert.deepEqual(urlsIn(B.nodes.get(schoolFolderId)), ['https://c.com/', 'https://a2.com/', 'https://new-after-restart.com/']);
});

await test('renaming the device renames its folder', async () => {
    const id = device().id;
    await browser.storage.local.set({ mirror_device_name: 'Desktop' });
    await sleep(300);
    assert.equal(B.nodes.get(id).title, 'Desktop');
});

await test('reopening a closed window reconnects it to the same folder (R5)', async () => {
    closeWindow(10);
    await sleep(300);
    const windowId = await Mirror2.reopen([schoolFolderId]);
    assert.equal(W.values.get(windowId).lsId, schoolLsid, 'same lsid');
    assert.equal(W.values.get(windowId).givenName, 'School 2026');
    assert.deepEqual(W.windows.get(windowId).tabs.map(t => t.url), ['https://c.com/', 'https://a2.com/', 'https://new-after-restart.com/'], 'blank tab removed');
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(B.nodes.get(schoolFolderId)), ['https://c.com/', 'https://a2.com/', 'https://new-after-restart.com/'], 'folder unchanged');
    addTab(windowId, 'https://after-reopen.com/');
    await sleep(DEBOUNCE);
    assert.equal(kids(schoolFolderId).length, 4, 'keeps mirroring into the same folder');
});

await test('reopening an already-open window just focuses it', async () => {
    const before = W.windows.size;
    const windowId = await Mirror2.reopen([schoolFolderId]);
    assert.equal(W.windows.size, before);
    assert.equal(W.focused, windowId);
});

await test("another device's window opens as a copy with its own folder", async () => {
    const other = await bookmarks.create({ parentId: root().id, title: 'Laptop' });
    const trip = await bookmarks.create({ parentId: other.id, title: 'Trip {"lsid":"laptop0001"}' });
    await bookmarks.create({ parentId: trip.id, title: 'Flights', url: 'https://flights.example/' });
    const windowId = await Mirror2.reopen([trip.id]);
    assert.notEqual(W.values.get(windowId).lsId, 'laptop0001');
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(folderNamed('Trip')), ['https://flights.example/'], 'copy saved on this device');
    assert.deepEqual(urlsIn(trip), ['https://flights.example/'], "other device's folder untouched");
});

await test('opening saved tabs into a window at a position', async () => {
    const id = [...W.windows.keys()][0];
    const before = W.windows.get(id).tabs.length;
    const [bm] = kids(schoolFolderId);
    await Mirror2.openBookmarks([bm.id], id, 0);
    assert.equal(W.windows.get(id).tabs.length, before + 1);
    assert.equal(W.windows.get(id).tabs[0].url, bm.url);
});

await test('stash saves the latest tabs, marks the folder stashed and closes the window', async () => {
    const windowId = W.nextWindow++;
    addWindow({ id: windowId, name: 'Project X', urls: ['https://x1.com/'] });
    browser.windows.onCreated.fire({ id: windowId });
    await Mirror2.onNamesUpdated([[windowId, 'Project X']]);
    await sleep(DEBOUNCE);
    addTab(windowId, 'https://x2.com/'); // Not synced yet when stash starts
    await Mirror2.stash(windowId);
    assert.equal(W.windows.has(windowId), false, 'window closed');
    const folder = folderNamed('Project X');
    assert.match(folder.title, /"stashed":true/);
    assert.deepEqual(urlsIn(folder), ['https://x1.com/', 'https://x2.com/'], 'latest tabs saved');
    assert.equal(Mirror2.parseFolderTitle(folder.title)[2], true);
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(folderNamed('Project X')), ['https://x1.com/', 'https://x2.com/'], 'closing did not empty the folder');
});

await test('unnamed and private windows are not stashed', async () => {
    const id = (await browser.windows.create()).id;
    await assert.rejects(Mirror2.stash(id), /Name the window/);
    assert.equal(W.windows.has(id), true);
    const privateId = W.nextWindow++;
    addWindow({ id: privateId, incognito: true, name: 'Secret', urls: ['https://s.com/'] });
    await assert.rejects(Mirror2.stash(privateId), /Private/);
});

await test('reopening a stashed window clears the stashed mark', async () => {
    const folder = folderNamed('Project X');
    const windowId = await Mirror2.reopen([folder.id]);
    await sleep(DEBOUNCE);
    assert.doesNotMatch(B.nodes.get(folder.id).title, /stashed/);
    assert.deepEqual(W.windows.get(windowId).tabs.map(t => t.url), ['https://x1.com/', 'https://x2.com/']);
    closeWindow(windowId);
    await sleep(300);
});

await test('closed windows move between Closed and Stashed; other devices are refused', async () => {
    const folder = folderNamed('Project X');
    await Mirror2.setStashed(folder.id, true);
    assert.match(B.nodes.get(folder.id).title, /"stashed":true/);
    await Mirror2.setStashed(folder.id, false);
    assert.doesNotMatch(B.nodes.get(folder.id).title, /stashed/);
    assert.deepEqual(urlsIn(folder), ['https://x1.com/', 'https://x2.com/'], 'tabs untouched');
    const laptopTrip = kids(kids(root().id).find(n => n.title === 'Laptop').id)[0];
    await assert.rejects(Mirror2.setStashed(laptopTrip.id, true), /this device/);
});

await test('opening a saved window as an unsaved copy leaves its folder alone', async () => {
    const folder = folderNamed('Project X');
    const titleBefore = B.nodes.get(folder.id).title;
    const foldersBefore = windowFolders().length;
    const windowId = await Mirror2.openCopy({ folderIds: [folder.id] });
    assert.deepEqual(W.windows.get(windowId).tabs.map(t => t.url), ['https://x1.com/', 'https://x2.com/']);
    assert.equal(W.values.get(windowId).givenName, undefined, 'no name');
    assert.equal(W.values.get(windowId).lsId, undefined, 'not linked to the folder');
    addTab(windowId, 'https://copy-only.com/');
    await sleep(DEBOUNCE);
    assert.equal(windowFolders().length, foldersBefore, 'no new folder');
    assert.equal(B.nodes.get(folder.id).title, titleBefore);
    assert.deepEqual(urlsIn(folder), ['https://x1.com/', 'https://x2.com/'], 'original unchanged');
    closeWindow(windowId);
    await sleep(300);
    assert.deepEqual(urlsIn(folder), ['https://x1.com/', 'https://x2.com/']);
});

await test('duplicating an open window, named, makes a separate saved window', async () => {
    const sourceId = W.nextWindow++;
    addWindow({ id: sourceId, name: 'Source', urls: ['https://s1.com/', 'https://s2.com/'] });
    browser.windows.onCreated.fire({ id: sourceId });
    await Mirror2.onNamesUpdated([[sourceId, 'Source']]);
    await sleep(DEBOUNCE);
    const copyId = await Mirror2.openCopy({ windowId: sourceId }, 'Source');
    assert.deepEqual(W.windows.get(copyId).tabs.map(t => t.url), ['https://s1.com/', 'https://s2.com/']);
    assert.notEqual(W.values.get(copyId).givenName, 'Source', 'name made unique');
    assert.notEqual(W.values.get(copyId).lsId, W.values.get(sourceId).lsId, 'own lsid');
    await sleep(DEBOUNCE);
    const copyFolder = folderNamed(W.values.get(copyId).givenName);
    assert.deepEqual(urlsIn(copyFolder), ['https://s1.com/', 'https://s2.com/'], 'copy saved in its own folder');
    addTab(copyId, 'https://only-in-copy.com/');
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(folderNamed('Source')), ['https://s1.com/', 'https://s2.com/'], 'source folder unchanged');
});

await test('duplicating an open window without a name makes an unsaved window', async () => {
    const sourceId = [...W.windows.keys()].find(id => W.values.get(id)?.givenName === 'Source');
    const foldersBefore = windowFolders().length;
    const copyId = await Mirror2.openCopy({ windowId: sourceId });
    assert.equal(W.windows.get(copyId).tabs.length, 2);
    assert.equal(W.values.get(copyId).givenName, undefined);
    await sleep(DEBOUNCE);
    assert.equal(windowFolders().length, foldersBefore);
});

await test('a Winger-style folder in this device folder is set up when reopened, keeping its tabs', async () => {
    const winger = await bookmarks.create({ parentId: device().id, title: 'Reading {"private":false}' });
    await bookmarks.create({ parentId: winger.id, title: 'Article {"pinned":true}', url: 'https://read.example/' });
    const foldersBefore = windowFolders().length;
    const windowId = await Mirror2.reopen([winger.id]);
    const [name, lsid] = Mirror2.parseFolderTitle(B.nodes.get(winger.id).title);
    assert.equal(name, 'Reading');
    assert.ok(lsid, 'folder got an lsid');
    assert.equal(W.values.get(windowId).lsId, lsid, 'window linked to the same folder');
    await sleep(DEBOUNCE);
    assert.equal(windowFolders().length, foldersBefore, 'no duplicate folder');
    assert.deepEqual(urlsIn(winger), ['https://read.example/']);
    closeWindow(windowId);
    await sleep(300);
});

await test('setting up a Tab Stash folder moves it into this device and keeps its subfolders', async () => {
    const tabStash = await bookmarks.create({ parentId: root().id, title: 'Tab Stash' });
    const saved = await bookmarks.create({ parentId: tabStash.id, title: 'saved-2024-05-01T12:00:00.000Z' });
    await bookmarks.create({ parentId: saved.id, title: 'One', url: 'https://one.example/' });
    const sub = await bookmarks.create({ parentId: saved.id, title: 'Nested' });
    await bookmarks.create({ parentId: sub.id, title: 'Deep', url: 'https://deep.example/' });
    await assert.rejects(Mirror2.adopt(saved.id, '  '), /name/);
    await Mirror2.adopt(saved.id, 'Research');
    const node = B.nodes.get(saved.id);
    assert.equal(node.parentId, device().id, 'moved into this device folder');
    assert.equal(Mirror2.parseFolderTitle(node.title)[0], 'Research');
    assert.ok(Mirror2.parseFolderTitle(node.title)[1]);
    // Open it, change the tabs: the nested folder must survive syncing
    const windowId = await Mirror2.reopen([saved.id]);
    addTab(windowId, 'https://two.example/');
    await sleep(DEBOUNCE);
    assert.deepEqual(urlsIn(saved).filter(Boolean), ['https://one.example/', 'https://two.example/']);
    assert.ok(B.nodes.has(sub.id), 'subfolder kept');
    assert.deepEqual(urlsIn(sub), ['https://deep.example/']);
    closeWindow(windowId);
    await sleep(300);
    await assert.rejects(Mirror2.adopt(outside.id, 'Nope'), /inside the Live Sessions folder/);
});

// ── Safety nets, merging, tidying, backup ──
const History = await import('../background/history.js');
let histWindowId, histLsid, histFolderId;

await test('a version is kept when many tabs close at once, and can be opened or restored', async () => {
    const five = ['1', '2', '3', '4', '5'].map(n => ({ title: `Page ${n}`, url: `https://h${n}.example/` }));
    histWindowId = await Mirror2.openCopy({ bookmarks: five }, 'History test');
    await sleep(DEBOUNCE);
    histLsid = W.values.get(histWindowId).lsId;
    histFolderId = folderNamed('History test').id;
    assert.equal(urlsIn(B.nodes.get(histFolderId)).length, 5);
    const w = W.windows.get(histWindowId);
    await browser.tabs.remove(w.tabs.slice(1).map(t => t.id)); // 4 of 5 tabs gone
    await sleep(DEBOUNCE);
    assert.equal(urlsIn(B.nodes.get(histFolderId)).length, 1);
    const versions = await History.getVersions(histLsid);
    assert.equal(versions.length, 1);
    assert.equal(versions[0].tabs.length, 5);
    const copyId = await Mirror2.restoreVersion(histLsid, versions[0].time, 'copy');
    assert.equal(W.windows.get(copyId).tabs.length, 5);
    assert.equal(W.values.get(copyId).givenName, undefined, 'opened as unsaved');
    closeWindow(copyId);
    const added = await Mirror2.restoreVersion(histLsid, versions[0].time, 'add');
    assert.equal(added, 4);
    await assert.rejects(Mirror2.restoreVersion(histLsid, versions[0].time, 'replace'), /Close the window/);
    closeWindow(histWindowId);
    await sleep(300);
    await bookmarks.removeTree(kids(histFolderId)[0].id); // Change it while closed
    assert.equal(await Mirror2.restoreVersion(histLsid, versions[0].time, 'replace'), 5);
    assert.equal(urlsIn(B.nodes.get(histFolderId)).length, 5);
});

await test('deleted saved windows go to Recently deleted and can be restored', async () => {
    const before = kids(histFolderId).map(n => n.url);
    const title = B.nodes.get(histFolderId).title;
    await Mirror2.deleteSaved(histFolderId);
    assert.equal(B.nodes.has(histFolderId), false);
    const [entry] = await History.getTrash();
    assert.equal(entry.name, 'History test');
    await assert.rejects(Mirror2.deleteSaved(outside.id), /Only saved windows/);
    const folder = await Mirror2.restoreDeleted(entry.id);
    assert.equal(folder.parentId, device().id);
    assert.equal(folder.title, title, 'same name and lsid');
    assert.deepEqual(urlsIn(folder), before);
    assert.equal((await History.getTrash()).length, 0);
    histFolderId = folder.id;
});

await test("another device's tabs can be merged in; duplicates removed", async () => {
    const laptop = await bookmarks.create({ parentId: root().id, title: 'Laptop' });
    const other = await bookmarks.create({ parentId: laptop.id, title: 'History test {"lsid":"laptop0001"}' });
    await bookmarks.create({ parentId: other.id, title: 'Page 1', url: 'https://h1.example/' });
    await bookmarks.create({ parentId: other.id, title: 'New one', url: 'https://new.example/' });
    assert.equal(await Mirror2.mergeFrom(other.id, { folderId: histFolderId }), 1);
    assert.ok(urlsIn(B.nodes.get(histFolderId)).includes('https://new.example/'));
    assert.equal(await Mirror2.mergeFrom(other.id, { folderId: histFolderId }), 0, 'nothing new the second time');
    await bookmarks.create({ parentId: histFolderId, title: 'Again', url: 'https://h2.example/' });
    assert.equal(await Mirror2.removeDuplicates({ folderId: histFolderId }), 1);
    addWindow({ id: 300, urls: ['https://d.example/', 'https://e.example/', 'https://d.example/', 'about:newtab', 'about:newtab'] });
    assert.equal(await Mirror2.removeDuplicates({ windowId: 300 }), 1, 'new-tab pages are left alone');
    assert.deepEqual(W.windows.get(300).tabs.map(t => t.url), ['https://d.example/', 'https://e.example/', 'about:newtab', 'about:newtab']);
});

await test('tabs and links can be saved into a closed saved window', async () => {
    const tabId = W.windows.get(300).tabs[1].id; // e.example
    const before = urlsIn(B.nodes.get(histFolderId)).length;
    assert.equal(await Mirror2.saveToFolder(histFolderId, { tabIds: [tabId] }), 1);
    assert.equal(W.windows.get(300).tabs.some(t => t.id === tabId), false, 'tab closed');
    assert.equal(await Mirror2.saveToFolder(histFolderId, { links: [{ url: 'https://link.example/', title: 'A link' }] }), 1);
    const urls = urlsIn(B.nodes.get(histFolderId));
    assert.equal(urls.length, before + 2);
    assert.ok(urls.includes('https://e.example/') && urls.includes('https://link.example/'));
    await assert.rejects(Mirror2.saveToFolder(outside.id, { links: [] }), /saved windows/);
});

await test('a backup exports every device and imports as folders to set up', async () => {
    const backup = await Mirror2.exportBackup();
    assert.equal(backup.format, Mirror2.BACKUP_FORMAT);
    assert.ok(backup.folders.some(f => f.title === 'Laptop'));
    const count = await Mirror2.importBackup(JSON.parse(JSON.stringify(backup)));
    assert.ok(count >= 2);
    const holder = kids(root().id).find(n => n.title.startsWith('Imported '));
    assert.ok(holder);
    for (const folder of kids(holder.id))
        assert.equal(Mirror2.parseFolderTitle(folder.title)[1], null, 'imported windows have no lsid');
    assert.ok(kids(holder.id).some(f => f.title === 'History test' && urlsIn(f).includes('https://link.example/')));
    await assert.rejects(Mirror2.importBackup({ hello: 1 }), /not a Live Sessions backup/);
});

await test('right-click menu lists windows and saved windows, and moves a tab into a saved window', async () => {
    const items = new Map();
    browser.menus = {
        create: props => { items.set(props.id, { ...props }); },
        remove: async id => { items.delete(id); },
        update: async (id, props) => { Object.assign(items.get(id) ?? {}, props); },
        refresh: () => {},
    };
    browser.sidebarAction = { open: async () => {}, toggle: async () => {}, isOpen: async () => false };
    const LsMenu = await import('../background/ls.menu.js');
    LsMenu.init();
    assert.ok(items.has('ls') && items.has('ls-move') && items.has('ls-stash'));
    addWindow({ id: 301, name: 'Menu test', urls: ['https://m1.example/', 'https://m2.example/'] });
    const tab = { ...W.windows.get(301).tabs[0], highlighted: false, incognito: false };
    assert.equal(await LsMenu.handleShow({ contexts: ['tab'], menuIds: ['ls'] }, tab), true);
    const children = parentId => [...items.values()].filter(i => i.parentId === parentId && i.type !== 'separator').map(i => i.title);
    assert.ok(children('ls-move').includes('T:https://d.example/'), 'other open windows listed by title');
    assert.ok(!children('ls-move').includes('T:https://m1.example/'), 'not its own window');
    assert.ok(children('ls-move').includes('History test (saved, closed)'));
    assert.ok(children('ls-open').includes('History test'));
    assert.equal(items.get('ls-name').title, '&Rename "Menu test"…');
    const before = urlsIn(B.nodes.get(histFolderId)).length;
    assert.equal(await LsMenu.handleClick({ menuItemId: `ls-move:f:${histFolderId}`, modifiers: [] }, tab), true);
    assert.equal(urlsIn(B.nodes.get(histFolderId)).length, before + 1);
    assert.equal(W.windows.get(301).tabs.length, 1, 'tab moved out of the window');
    assert.equal(await LsMenu.handleClick({ menuItemId: 'other', modifiers: [] }, tab), false, 'leaves other menus alone');
    await LsMenu.finishPrompt({ action: 'name', windowId: 301 }, 'Trip');
    assert.equal(W.values.get(301).givenName, 'Trip 2', 'names stay unique among open windows');
});

await test('windows merge: open into open, saved into open, saved into saved', async () => {
    // Open unnamed window into an open window: new tabs move, tabs it already has are dropped, the window closes
    addWindow({ id: 400, name: 'Target', urls: ['https://t1.example/'] });
    addWindow({ id: 401, urls: ['https://t1.example/', 'https://s1.example/', 'about:newtab'] });
    const r1 = await Mirror2.mergeWindows([{ windowId: 401 }], { windowId: 400 });
    assert.deepEqual(r1, { added: 1, merged: 1 });
    assert.deepEqual(W.windows.get(400).tabs.map(t => t.url), ['https://t1.example/', 'https://s1.example/']);
    assert.equal(W.windows.has(401), false, 'source window closed');
    // A closed saved window into the open window: its tabs open there, and it goes to Recently deleted
    const a = await bookmarks.create({ parentId: device().id, title: 'Merge A {"lsid":"mergeA0001"}' });
    await bookmarks.create({ parentId: a.id, title: 'S1', url: 'https://s1.example/' });
    await bookmarks.create({ parentId: a.id, title: 'A2', url: 'https://a2.example/' });
    const r2 = await Mirror2.mergeWindows([{ folderId: a.id }], { windowId: 400 });
    assert.equal(r2.added, 1);
    assert.ok(W.windows.get(400).tabs.some(t => t.url === 'https://a2.example/'));
    assert.equal(B.nodes.has(a.id), false);
    assert.ok((await History.getTrash()).some(e => e.name === 'Merge A'), 'recoverable');
    // Saved into saved; another device's copy is only copied from
    const b = await bookmarks.create({ parentId: device().id, title: 'Merge B {"lsid":"mergeB0001"}' });
    await bookmarks.create({ parentId: b.id, title: 'B1', url: 'https://b1.example/' });
    const c = await bookmarks.create({ parentId: device().id, title: 'Merge C {"lsid":"mergeC0001"}' });
    await bookmarks.create({ parentId: c.id, title: 'B1', url: 'https://b1.example/' });
    await bookmarks.create({ parentId: c.id, title: 'C2', url: 'https://c2.example/' });
    const laptop = kids(root().id).find(n => n.title === 'Laptop');
    const remote = await bookmarks.create({ parentId: laptop.id, title: 'Far {"lsid":"far0000001"}' });
    await bookmarks.create({ parentId: remote.id, title: 'F', url: 'https://far.example/' });
    const r3 = await Mirror2.mergeWindows([{ folderId: c.id }, { folderId: remote.id }], { folderId: b.id });
    assert.deepEqual(r3, { added: 2, merged: 2 });
    assert.deepEqual(urlsIn(B.nodes.get(b.id)), ['https://b1.example/', 'https://c2.example/', 'https://far.example/']);
    assert.equal(B.nodes.has(c.id), false);
    assert.ok(B.nodes.has(remote.id), "other device's folder untouched");
    await assert.rejects(Mirror2.mergeWindows([{ windowId: 400 }], { folderId: remote.id }), /saved windows/);
});

await test('closed unnamed windows are kept (not in bookmarks); reopen, name, expire, restore', async () => {
    await sleep(2500); // Let earlier closes settle (two module copies are loaded in this file, so both react)
    for (const e of await History.getLoose()) await History.takeLoose(e.id);
    const before = windowFolders().length;
    addWindow({ id: 500, urls: ['https://keep1.example/', 'https://keep2.example/'] });
    browser.windows.onCreated.fire({ id: 500 });
    browser.tabs.onCreated.fire({ windowId: 500 });
    await sleep(DEBOUNCE);
    closeWindow(500);
    await sleep(2500);
    assert.equal(windowFolders().length, before, 'no bookmark folder made');
    const kept = (await History.getLoose()).find(e => e.children.some(c => c.url === 'https://keep1.example/'));
    assert.ok(kept, 'kept in local storage');
    assert.equal(kept.name, 'T:https://keep1.example/', 'named after its first tab');
    // Reopen: an ordinary unnamed window, and it leaves the list
    const windowId = await Mirror2.openLoose(kept.id);
    assert.deepEqual(W.windows.get(windowId).tabs.map(t => t.url), ['https://keep1.example/', 'https://keep2.example/']);
    assert.equal(W.values.get(windowId).givenName, undefined);
    assert.ok(!(await History.getLoose()).some(e => e.id === kept.id));
    // Naming one keeps it as a saved (bookmarked) window
    const b = await History.addLoose({ name: 'Recipes', children: [{ title: 'R', url: 'https://r.example/' }] });
    const folder = await Mirror2.keepLoose(b.id, 'Dinner ideas', { stashed: true, note: 'for Sunday' });
    assert.equal(folder.title, 'Dinner ideas {"lsid":"' + Mirror2.parseFolderTitle(folder.title)[1] + '","stashed":true,"note":"for Sunday","keep":true}');
    assert.deepEqual(urlsIn(folder), ['https://r.example/']);
    // Expiry sends it to the Recycle bin; restoring brings it back to the list, not to bookmarks
    const c = await History.addLoose({ name: 'Old tabs', children: [{ title: 'O', url: 'https://o.example/' }], time: Date.now() - 20 * 86400000 });
    await Mirror2.expireClosed();
    assert.ok(!(await History.getLoose()).some(e => e.id === c.id));
    const binned = (await History.getTrash()).find(e => e.name === 'Old tabs');
    assert.ok(binned?.loose);
    assert.equal(await Mirror2.restoreDeleted(binned.id), null);
    assert.ok((await History.getLoose()).some(e => e.name === 'Old tabs'));
});

await test('unnamed folders from older versions move out of bookmarks', async () => {
    const f = await bookmarks.create({ parentId: device().id, title: 'Old unnamed {"lsid":"unnold0001","unnamed":true}' });
    await bookmarks.create({ parentId: f.id, title: 'U', url: 'https://u.example/' });
    const Mirror4 = await import('../background/mirror.js?migrate');
    Mirror4.init();
    await sleep(SETTLE + 500);
    assert.equal(B.nodes.has(f.id), false, 'folder removed');
    assert.ok((await History.getLoose()).some(e => e.name === 'Old unnamed' && e.children[0].url === 'https://u.example/'));
});

await test('the Recycle bin keeps windows for the chosen number of days (0 = until emptied)', async () => {
    await browser.storage.local.set({ 'ls:trash': [
        { id: 'bin1', time: Date.now() - 10 * 86400000, name: 'Ten days', title: 'Ten days {"lsid":"bin0000001"}', device: '', children: [] },
        { id: 'bin2', time: Date.now() - 400 * 86400000, name: 'Ancient', title: 'Ancient {"lsid":"bin0000002"}', device: '', children: [] },
    ] });
    await browser.storage.session.set({ trash_keep_days: 7 });
    assert.deepEqual((await History.getTrash()).map(e => e.id), []);
    await browser.storage.session.set({ trash_keep_days: 30 });
    assert.deepEqual((await History.getTrash()).map(e => e.id), ['bin1']);
    await browser.storage.session.set({ trash_keep_days: 0 });
    assert.deepEqual((await History.getTrash()).map(e => e.id), ['bin1', 'bin2']);
    await browser.storage.session.set({ trash_keep_days: 30 });
});

await test('closed windows unused for the set number of days go to the Recycle bin; stashed never do', async () => {
    const old = await bookmarks.create({ parentId: device().id, title: 'Old closed {"lsid":"oldclosed1"}' });
    await bookmarks.create({ parentId: old.id, title: 'O', url: 'https://old.example/' });
    const kept = await bookmarks.create({ parentId: device().id, title: 'Old stash {"lsid":"oldstash01","stashed":true}' });
    await Mirror2.expireClosed(); // First seen: its clock starts now
    assert.ok(B.nodes.has(old.id));
    const times = await History.getClosedTimes();
    times.oldclosed1 = Date.now() - 15 * 86400000;
    times.oldstash01 = Date.now() - 400 * 86400000;
    await History.setClosedTimes(times);
    assert.equal(await Mirror2.expireClosed(), 1);
    assert.equal(B.nodes.has(old.id), false);
    assert.ok((await History.getTrash()).some(e => e.name === 'Old closed'), 'recoverable');
    assert.ok(B.nodes.has(kept.id), 'stashed windows never expire');
    // 0 days = never
    const old2 = await bookmarks.create({ parentId: device().id, title: 'Old closed 2 {"lsid":"oldclosed2"}' });
    await History.setClosedTimes({ ...(await History.getClosedTimes()), oldclosed2: 1 });
    await browser.storage.session.set({ closed_expire_days: 0 });
    assert.equal(await Mirror2.expireClosed(), 0);
    assert.ok(B.nodes.has(old2.id));
    await browser.storage.session.set({ closed_expire_days: 14 });
    await Mirror2.setStashed(old2.id, true);
});

await test('stashed windows can expire too (off by default); snoozed ones wait; days are capped at 365', async () => {
    const st = await bookmarks.create({ parentId: device().id, title: 'Long stash {"lsid":"longst0001","stashed":true}' });
    const sn = await bookmarks.create({ parentId: device().id, title: `Snoozed stash {"lsid":"snzst00001","stashed":true,"until":${Date.now() + 86400000}}` });
    await Mirror2.expireClosed();
    const times = await History.getClosedTimes();
    times.longst0001 = times.snzst00001 = Date.now() - 50 * 86400000;
    await History.setClosedTimes(times);
    await Mirror2.expireClosed();
    assert.ok(B.nodes.has(st.id), 'never by default');
    await browser.storage.session.set({ stashed_expire_days: 30 });
    await Mirror2.expireClosed();
    assert.equal(B.nodes.has(st.id), false, 'expired after 30 days');
    assert.ok(B.nodes.has(sn.id), 'snoozed: waits until it is back');
    // Over 365 is treated as 365
    const old = await bookmarks.create({ parentId: device().id, title: 'Very old {"lsid":"veryold001"}' });
    await Mirror2.expireClosed();
    await History.setClosedTimes({ ...(await History.getClosedTimes()), veryold001: Date.now() - 400 * 86400000 });
    await browser.storage.session.set({ closed_expire_days: 5000 });
    await Mirror2.expireClosed();
    assert.equal(B.nodes.has(old.id), false);
    await browser.storage.session.set({ closed_expire_days: 14, stashed_expire_days: 0 });
    await Mirror2.setStashInfo(sn.id, { until: 0 });
});

await test('stashes keep a note and a snooze; when it ends the window reopens, or is marked', async () => {
    const f = await bookmarks.create({ parentId: device().id, title: 'Trip plans {"lsid":"snooze0001","stashed":true}' });
    await bookmarks.create({ parentId: f.id, title: 'Flights', url: 'https://flights.example/' });
    const soon = Date.now() - 1000;
    await Mirror2.setStashInfo(f.id, { until: soon, note: 'book before Friday' });
    let [, , stashed, meta] = Mirror2.parseFolderTitle(B.nodes.get(f.id).title);
    assert.ok(stashed);
    assert.deepEqual([meta.until, meta.note], [soon, 'book before Friday']);
    // Notify only: marked as back, not opened
    await browser.storage.session.set({ snooze_action: 'notify' });
    const windowsBefore = W.windows.size;
    await Mirror2.wake(f.id);
    meta = Mirror2.parseFolderTitle(B.nodes.get(f.id).title)[3];
    assert.equal(meta.woke, true);
    assert.equal(meta.until, undefined);
    assert.equal(W.windows.size, windowsBefore, 'not opened');
    // Reopen (the default)
    await Mirror2.setStashInfo(f.id, { until: Date.now() - 1000 });
    assert.ok(!Mirror2.parseFolderTitle(B.nodes.get(f.id).title)[3].woke, 'snoozing again clears the mark');
    await browser.storage.session.set({ snooze_action: 'reopen' });
    await Mirror2.wake(f.id);
    assert.equal(W.windows.size, windowsBefore + 1, 'reopened');
    // Clearing
    const g = await bookmarks.create({ parentId: device().id, title: 'Later {"lsid":"snooze0002","stashed":true,"until":99999999999999,"note":"x"}' });
    await Mirror2.setStashInfo(g.id, { until: 0, note: '' });
    assert.equal(B.nodes.get(g.id).title, 'Later {"lsid":"snooze0002","stashed":true}');
    await Mirror2.wake(g.id); // No snooze: nothing happens
    assert.ok(B.nodes.has(g.id));
});

await test('a stash window goes back to Stashed when closed; ordinary named windows go to Closed', async () => {
    const openAndSave = async (id, name) => {
        addWindow({ id, name, urls: [`https://${id}.example/`] });
        browser.windows.onCreated.fire({ id });
        browser.tabs.onCreated.fire({ windowId: id });
        await sleep(DEBOUNCE + 500);
        return folderNamed(name);
    };
    const info = f => Mirror2.parseFolderTitle(B.nodes.get(f.id).title);
    const plain = await openAndSave(600, 'Plain window');
    const kept = await openAndSave(601, 'Stash window');
    await Mirror2.setKeepStashed(kept.id, true);
    await sleep(DEBOUNCE + 500); // A sync of the open window keeps the mark
    assert.equal(info(kept)[3].keep, true);
    closeWindow(600);
    closeWindow(601);
    await sleep(2500);
    assert.equal(info(plain)[2], false, 'ordinary window goes to Closed');
    assert.equal(info(kept)[2], true, 'stash window goes back to Stashed');
    await assert.rejects(Mirror2.setKeepStashed(kept.id, false), /Closed/);
    await Mirror2.setStashed(kept.id, false);
    assert.ok(!info(kept)[3].keep, 'moving it to Closed makes it ordinary');
    await Mirror2.setStashed(plain.id, true);
    assert.equal(info(plain)[3].keep, true, 'stashing makes it a stash window');
});

await test('an older folder of this computer merges in: duplicates to the Recycle bin, the rest moved', async () => {
    const existing = windowFolders().find(f => f.title.includes('"lsid"'));
    const [existingName] = Mirror2.parseFolderTitle(existing.title);
    const old = await bookmarks.create({ parentId: root().id, title: 'Old PC' });
    const dup = await bookmarks.create({ parentId: old.id, title: `${existingName} {"lsid":"olddup0001"}` });
    await bookmarks.create({ parentId: dup.id, title: 'x', url: 'https://dup.example/' });
    const keep = await bookmarks.create({ parentId: old.id, title: 'Only on old {"lsid":"oldonly001"}' });
    const result = await Mirror2.mergeDeviceFolder(old.id);
    assert.deepEqual(result, { moved: 1, binned: 1 });
    assert.equal(B.nodes.get(keep.id).parentId, device().id);
    assert.ok(!B.nodes.has(old.id), 'emptied folder removed');
    assert.ok((await History.getTrash()).some(e => e.name === existingName));
    await assert.rejects(Mirror2.mergeDeviceFolder(device().id));
});

await test('after a reinstall (made-up computer name) the old computer folder is taken back, with its name', async () => {
    await browser.storage.local.set({ mirror_device_name: 'Windows (abcd)' });
    await sleep(300);
    const fresh = device();
    assert.equal(fresh.title, 'Windows (abcd)');
    const old = await bookmarks.create({ parentId: root().id, title: 'Old PC' });
    const kept = await bookmarks.create({ parentId: old.id, title: 'Kept window {"lsid":"keptold001"}' });
    const freshCount = windowFolders().length;
    const result = await Mirror2.adoptDeviceFolder(old.id);
    assert.equal(result.name, 'Old PC');
    assert.equal((await browser.storage.local.get('mirror_device_name')).mirror_device_name, 'Old PC');
    assert.ok(!B.nodes.has(fresh.id), 'the made-up folder is emptied and removed');
    assert.equal((await browser.storage.local.get('_mirror_device_folder_id'))._mirror_device_folder_id, old.id);
    assert.ok(kids(old.id).some(n => n.id === kept.id));
    assert.ok(kids(old.id).filter(n => n.type === 'folder').length >= freshCount, 'windows saved meanwhile moved in');
    await browser.storage.local.set({ mirror_device_name: 'Desktop' });
    await sleep(300);
});

await test('the Live Sessions folder is found wherever it is moved', async () => {
    const rootId = root().id;
    await bookmarks.move(rootId, { parentId: 'toolbar_____' });
    delete browser.storage._local.d._mirror_root_id; // As if the remembered id were lost
    const Mirror3 = await import('../background/mirror.js?moved');
    const ids = await Mirror3.getFolderIds();
    assert.equal(ids.rootId, rootId, 'same folder, now in the toolbar');
    assert.equal(kids('unfiled_____').filter(n => n.title === 'Live Sessions').length, 0, 'no new folder made');
});

console.log(`\n${passed} tests passed`);
process.exit(0);
