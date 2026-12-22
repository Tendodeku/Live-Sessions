# SPEC: Firefox window and tab manager (fork of Winger)

Handoff from a planning chat. Read this whole file, then read the existing code, then propose a plan for Phase 1 and wait for my OK before editing.

## 1. Goal
One extension that is a **live window manager**: named windows, the tabs inside them, kept saved as bookmarks automatically.

## 2. Source projects
| Project | Role | What I like | License |
|---|---|---|---|
| https://github.com/l10nelw/winger | **Base (fork)** | Naming windows, switching between live windows, names persist, bookmark stashing | GPL-3.0 |
| https://github.com/josh-berry/tab-stash | Feature reference | Seeing tabs, stored as bookmarks | MPL-2.0 |
| https://github.com/sienori/Tab-Session-Manager | **Design inspiration only** | Overall layout, different categories of saved items | MPL-2.0 |

What I dislike about Tab Session Manager: it saves static sessions. Its live update does not recognize the same windows after I close and reopen them, and it does not store to bookmarks, which makes syncing across devices harder.

License rules: the result stays GPL-3.0. Keep existing copyright notices. Keep MPL headers on any file copied from Tab Stash and note where it came from. Do not copy Tab Session Manager's code or assets.

## 3. Requirements
- R1. Name windows, see them, switch between them (keep Winger's behaviour).
- R2. See the tabs inside each window.
- R3. Named windows are **always** mirrored to bookmarks. No manual save and no "turn on live update" toggle.
- R4. After closing and reopening Firefox or a window, the window is recognised as the same one (e.g. "School").
- R5. Closed named windows stay listed and reopen in one click.
- R6. Saved data lives in bookmarks so Firefox Sync can carry it across devices.
- R7. A layout inspired by Tab Session Manager.

## 4. Decisions
- Name: **Live Sessions**. (Confirmed 2026-12-08.)
- A1. Only **named** windows are mirrored. (Confirmed 2026-12-08.)
- A2. Desktop-only extension. Android access is through Firefox Sync's synced bookmarks, not the extension. (Pending: user asked about an Android tab-manager version; Firefox for Android has no `bookmarks` extension API.)
- D1. Keep Winger's JSON annotations in bookmark titles (pinned, muted, container, tab group, active tab). (Confirmed 2026-12-08.)
- D2. Removing a window's name **deletes** its mirror folder. (Confirmed 2026-12-08.)
- D3. `bookmarks` becomes a **required** permission. (Confirmed 2026-12-08.)
- D4. **Per-device folders, merged list.** Bookmarks: `Other Bookmarks / Live Sessions / <device> / <window> {"lsid":"..."}`. Each device writes only its own folder; the UI (Phase 3+) shows one merged entry per window name. (Confirmed 2026-12-08.)
- Working rule: only ask about core design choices; decide the rest and report it. (2026-12-08.)

### Phase 2 implementation decisions (made by Claude, 2026-12-08)
- Root folder is created in **Other Bookmarks** (not the toolbar) to avoid clutter; Firefox Android shows it under Bookmarks. The user may move it anywhere (user request): it's tracked by id, and found by title (oldest "Live Sessions" folder) if the id is lost.
- Imported folders (user request): any folder in Live Sessions without an lsid (copied from Winger, Tab Stash, or by hand) is listed under **Needs setup** in amber. **Set up** asks for a name (Tab Stash's `saved-<date>` titles get a readable suggestion), moves the folder into this device's folder and tags it with a new lsid; bookmarks are untouched. A folder dropped directly into Live Sessions (it has bookmarks of its own) counts as one window, not a device. Opening an untagged folder in this device's folder tags it automatically. Syncing never deletes subfolders or separators inside a window folder.
- Device name defaults to e.g. `Windows (3f9a)`; changeable in Settings > Live mirroring, which renames the device folder.
- Window identity: random `lsid` stored via `sessions.setWindowValue('lsId')` and in the folder title annotation. Duplicate lsid among open windows -> newer window gets a new lsid.
- Writes debounced 1 s per window and diffed (update/move/create/remove only what changed) to limit Sync traffic.
- Startup: no writes until no new windows/tabs for 3 s (max 30 s).
- Closing: first tab removal with `isWindowClosing` freezes the folder; resumes after 10 s if the window didn't actually close.
- Not saved: empty new-tab pages (`about:blank`, `about:newtab`, `about:home`), tab opener (parent) links (they change every run), back/forward history, window size/position. Switching tabs alone does not trigger a write.
- A folder deleted by hand is recreated on the next change in that window.
- Winger's Stash feature is left as is (separate `Stashed Windows` folder); revisit in Phase 3.
- Automated tests: `node tests/mirror.test.mjs` (fake browser API). `web-ext-config.mjs` keeps tests and SPEC out of the package.

### Tab manager (Phases 3-5 combined, 2026-12-08)
- User decisions: manager lives in the **sidebar and as a full page** (same code); first version has **go to tab, close tabs, drag between windows, search all tabs**.
- Claude's decisions:
  - Files: `manager/manager.html|css|js`. Sidebar = narrow accordion; full page (`#page`, >= 760px wide) = window list left, selected window's tabs right.
  - Open with: F2 (sidebar), the ☰ button in the toolbar panel (opens sidebar), and Full page / Sidebar buttons in the manager. Winger's panel stays as the quick switcher.
  - Window list: open windows, then closed windows (this device's saved folders whose window isn't open, plus windows only saved on other devices). Same-name windows from other devices are merged under one entry, shown as read-only "On <device>" sections.
  - Clicking a saved (closed-window) tab opens just that tab in the current window; the window's **Open** button reopens the whole window, which reconnects to its folder. **Open all devices** merges tabs from every device's copy (duplicate URLs skipped).
  - Ctrl/Cmd-click and Shift-click select several rows; Delete key or Close selected closes them. Other devices' saved tabs can't be closed, deleted or moved out (only copied).
  - Dragging: into an open window = move tabs / open saved tabs there (this device's saved copies are removed); into a closed window = save tabs there and close them. Private <-> normal moves are refused with a message.
  - Rename a window from ⋯ or F2 (open windows and this device's closed ones). (Double-click used to rename; since 1.7.9 it switches/reopens.) Removing a name asks first because it deletes the saved folder (D2). Deleting a closed window asks first.
  - Saved tabs have no favicon (Firefox doesn't expose bookmark icons to extensions); a letter badge is shown instead.
  - Visual check: `tests/manager.harness.html` renders the manager with a fake browser API (serve the repo over http).

### Panel features in the manager, stash, window order (2026-12-08)
- User decisions: everything the toolbar panel does should also be in the manager; windows can be dragged into order and sorted (name, modified, etc.). **Stash = close + archive**: stashing saves the window, closes it, and lists it under a separate **Stashed** heading (not mixed with windows that were simply closed).
- Claude's decisions:
  - Stash marks the window's own folder title `{"lsid":"…","stashed":true}`, so it syncs. Reopening clears the mark (the next sync rewrites the title). Stash first does a final forced sync while other syncs of that window are frozen. If it's the last window, a new empty window opens first so Firefox doesn't quit. Private windows can't be stashed; an unnamed window is named first (prompt).
  - Closed windows can be moved between Closed and Stashed (this device's folders only). A window only on other devices counts as stashed if every device stashed it.
  - The panel's stash button now uses this stash for named windows (or windows named in the panel). Winger's old Stashed Windows folder is still used for unnamed windows when Winger's stash setting is on. BEHAVIOR CHANGE.
  - Window header: Go / Open stay as buttons; everything else is in a ⋯ menu (also right-click): rename, stash, new tab, close window (asks only if the window is unnamed or private, since it isn't saved), move selected tabs here, open with every device's tabs, move to Closed/Stashed, delete.
  - Top bar: + Window (and + Private when allowed in private windows), with an optional name; Sort (My order, Name, Recently used, Most tabs); Full page/Sidebar; Settings; Help. When tabs are selected a bar offers To new window / Close / Clear.
  - Window order: drag a window header within its heading (Open, Closed, Stashed). Dragging switches Sort to "My order", starting from the order on screen. Order and sort are remembered per computer (localStorage), keyed by the window's lsid so they survive restarts; new windows go at the end. "Recently used" = last tab access for open windows, last folder change for closed ones.
  - Copies (user request): open windows have **Duplicate window…**; saved windows have **Open as unsaved window** (one click) and **Open as a copy…**. The copy is a new window; the source window/folder is never changed. Blank name = ordinary unsaved window; a name (made unique) = a new saved window with its own lsid and folder. Tab properties (pinned, container, group) are copied; opener links aren't. A private window's duplicate is private.
  - New icon (user request), original design: fanned tab cards (teal, blue, white with coloured favicon dots) and a gold bookmark ribbon, dark outlines, transparent background like Winger's (`icons/live-sessions.svg`). Winger's logo removed.
  - Right-click menu (user request; `background/ls.menu.js`, replaces Winger's "Send to Window"): one "Live Sessions" item on tab, page and link menus. Move tab(s) to open windows / closed saved windows (bookmarked into the folder, tab closed) / new window / new saved window; open link in the same; name, stash, duplicate (unsaved or saved), close duplicates; open saved window; open sidebar / full page. Names are asked in a small popup window (`page/prompt.html`) because menus can't take text.
  - Shortcuts added: find window (sidebar + search, Shift+Alt+F), name window (Shift+Alt+N), stash window (Shift+Alt+S); duplicate window, move tab to new window and open full page have no default key.
  - Badge: `badge_saved_mark` (default on) shows a green ✓ on saved windows (green name badge if `show_badge`).
  - Safety nets (`background/history.js`, local storage keys `ls:*`, this device only, 30 days): versions per lsid (before a rewrite, at most every 15 min, or immediately if ≥3 tabs and ≥30% are about to go; max 25), Recently deleted (manager deletes go here; max 50), backup export/import (JSON of the whole Live Sessions folder; import goes into `Live Sessions / Imported <date>` without lsids, so it shows under Needs setup).
  - Merge and tidy: "Add missing tabs from <device>" (other device's same-name folder → this window/folder, URLs not already there); "Close/Remove duplicate tabs"; closed windows unused for 90 days are tagged.
  - Merge (user request): `Mirror.mergeWindows(sources, target)`. Target = an open window or one of this device's closed saved windows. Sources = any open windows or saved folders (including imported and other devices'). URLs the target has are skipped. Open sources close (synced one last time first); this device's/imported source folders go to Recently deleted (undo); other devices' folders are only copied from. Private windows can't merge into a saved (closed) window. Manager: "Merge windows into this one…" (checklist). Right-click: "Merge this window into ▸".
  - Toolbar panel redesigned (user request; `popup/panel.*`), Winger's panel removed along with its settings (send/bring buttons, compact, slash commands) and Winger's bookmark-stash settings (Live Sessions' Stash replaces it). Panel: "This window" card (name field, ✓ Saved status, Stash / Duplicate / Close duplicates), search over names and tabs, open windows (Move tab here), this device's saved windows (Save tab here; 8 then "Show more"), other devices' windows not present here, Needs-setup link; footer + Window / + Private. Click switch/reopen, Shift: take tab along.
  - Stashed vs Closed: both are saved and reopen the same way; Stashed is a separate shelf for windows put away on purpose (`"stashed":true` in the folder annotation).

### Closed vs Stashed redesign (user decision "1 + 2", 2026-12-09)
- User decisions: **Closed = automatic, short-term**: every closed window lands there, unnamed ones too; unused for a set number of days (setting, default 14) → Recently deleted (30 more days); reopening or naming brings it back. **Stashed = deliberate, long-term**: never expires; **snooze** ("until tomorrow / next Monday / a date") reopens it or notifies; optional one-line **note**. **Stashed above Closed** by default, and the user can reorder the sections.
- Claude's decisions:
  - Folder annotation gains `until` (ms), `woke`, `note` (stashed only, ≤200 chars) and `unnamed` (`sessions.js` has the shared `folderTitle`/`parseFolderTitle`). Reopening a stashed window clears them all (the next sync rewrites the title), as before.
  - Unnamed windows: the mirror keeps an in-memory snapshot of each unnamed window's tabs (refreshed on the usual debounced sync, never written). When one closes (not by Live Sessions itself, i.e. not stash/merge), after 2 s a folder `"<first tab title>" {"lsid":…,"unnamed":true}` is created. The 2 s delay means windows closed by quitting Firefox aren't kept (session restore brings them back); on startup, unnamed folders made in the last 15 minutes whose tabs exactly match an open window are removed. Reopening an unnamed closed window opens it as an ordinary unsaved window and removes the folder; naming it (rename) or stashing it drops the `unnamed` mark and keeps it as a saved window.
  - Expiry clock: `ls:closed` in local storage maps lsid → time it was closed (set on close, on Move to Closed, and on restore from Recently deleted; the first time an older closed folder is seen, the clock starts then). Checked at startup and every 6 hours (`alarms`). This device's folders only; other devices expire their own. `closed_expire_days` 0 = never. Tags: "goes in Nd" within 3 days.
  - Snooze: `alarms` per stashed folder (`ls:snooze:<folderId>`), re-created at startup. Setting `snooze_action`: `reopen` (default; also shows a notification) or `notify` (marks it `woke`, shown as a "back" badge, sorted first in the panel; clicking the notification reopens it). Needs the `notifications` permission (new in 1.1.0, so Firefox asks once on update).
  - Section order: setting `section_order` (default open, imported, stashed, closed); manager ⋯ → "Section order…" (↑/↓ dialog); the toolbar panel follows it (Needs setup is its link line there).
  - Close window from the manager no longer asks for unnamed windows (they're kept now); private windows still ask.
  - (Superseded below for unnamed windows: they're no longer bookmark folders.)
  - UI: manager ⋯ menus get "Stash with snooze or note…", "Change snooze or note…", "Cancel snooze", "Clear back mark", "Name and keep…"; panel gets a **Snooze…** button that opens note + preset chips + date picker; right-click gets "Stash until ▸" (presets, plus a link to the sidebar for a date/note). Notes are searchable.

### Recycle bin, unnamed windows out of bookmarks, section headings (user decisions, 2026-12-09)
- User decisions: "Recently deleted" is renamed **Recycle bin** and becomes its own section like Open/Stashed/Closed; the user picks how long it keeps windows and when closed windows expire. **Only unnamed closed windows** stay out of bookmarks (named closed windows stay bookmarks so other devices see them). Sections can be sorted freely; "Stashed" is renamed "Stashed windows".
- Claude's decisions:
  - Unnamed closed windows ("loose") live in local storage `ls:loose` (max 100, this device only), not in bookmarks. Reopen = ordinary unnamed window, entry removed. "Name and keep…" / rename / stash (with snooze or note) creates a normal saved folder. Expiry moves them to the bin (`loose: true`); restoring puts them back in the loose list. On startup, unnamed bookmark folders made by 1.1.0 are migrated into `ls:loose` and removed.
  - Settings dropdowns: `closed_expire_days` (1, 3, 7, 14, 30, 90 days, Never) and `trash_keep_days` (7, 30, 90, 365, 0 = until emptied; default 30). Bin capacity raised to 200.
  - `section_order` gains `bin`. Each section heading is draggable (drop above/below another heading) and has a ⇅ button (on hover) for the order dialog. Empty sections keep their heading with a short hint, so they can still be moved (Needs setup is hidden when empty). The bin heading toggles open/closed and shows how long it keeps windows plus "Empty Recycle bin".
  - Toolbar panel: "Stashed windows" heading; unnamed closed windows listed under Closed windows (click reopens; no "Save tab here").

### Keep times in days (user decision, 2026-12-09)
- User decision: every keep time is a number of days, up to 365, including the Recycle bin; stashed windows get one too.
- Claude's decisions: Settings has three number fields (0–365, whole days; values are clamped when saved and when read, `clampDays` in `sessions.js`): closed windows (`closed_expire_days`, default 14, 0 = never), stashed windows (`stashed_expire_days`, default 0 = never, so stashes stay kept unless the user opts in), Recycle bin (`trash_keep_days`, default 30, 0 = until emptied). An emptied field goes back to its default. Stashed clock = time stashed (`ls:closed` times are set on stash, Move to Stashed, keep-as-stashed, and when a snooze ends with "notify"); a snoozed stash never expires while its snooze is pending. "goes in Nd" tags show for stashed windows too when their setting is on.

### Colour in the sidebar and full page (user request, 2026-12-09)
- The manager uses the toolbar panel's palette: teal-blue gradient top bar with the logo (and name on the full page), state dots before every window (green saved, grey unnamed, purple private, green ring closed, grey ring unnamed-closed, blue dashed stashed, blue filled "back", dotted other computer, amber needs setup), coloured section chips (Open teal, Needs setup amber, Stashed blue, Closed green, Recycle bin rose), the current window highlighted like the panel's "This window" card, count pills, teal Go/Open buttons, a coloured line beside an expanded window's tabs. Light and dark both covered.

### One tool in three sizes, multi-select, stash windows (user requests, 2026-12-09) — 1.5.0
- The toolbar panel runs the manager itself (`popup/panel.html` loads `manager/manager.js` with `data-mode="panel"`): every sidebar feature works there. Panel extras: a "This window" strip (name, Stash, Snooze…, Duplicate, Close duplicates), a **Move tab here** button on other open windows, the panel closes after going somewhere. The old `panel.js`/`panel.css` are gone.
- Windows can be selected (tick box on hover, Ctrl+click, Shift+click for a range). A bar offers Open, Stash, Move to Closed, Merge…, Close and Delete, each only when it fits at least one selected window; results are reported in one status line.
- Stash windows: stashing sets `keep` in the folder's title data. A window with `keep` goes back to Stashed whenever it's closed; ordinary named windows still go to Closed. ⋯ → "Back to Stashed when closed" toggles it; moving a window to Closed clears it. (The user first asked for all named windows to go to Stashed, then chose this.)
- Look: "card catalogue", taken from the icon. Section headings are coloured tabs on a rule (Open teal, Needs setup amber, Stashed blue, Closed green-grey, Recycle bin red), sentence case. Each window has a state edge in the same colours and a gold bookmark ribbon when it's kept in bookmarks. The current window is a raised card with an offset dark outline. Tags are separate chips. Keyboard: window headers are focusable; arrows, Enter, Space, Ctrl+Space, context-menu key.

### Looks (user request, 2026-12-09) — 1.6.0
- The user rejected the card-catalogue look (blue-ish dark, too busy). They picked Quiet, One accent and Soft panels from mockups, a red accent, small state dots, and a black dark mode that can be changed (pure black too harsh for every day, near black too light).
- Settings: `look` ('accent' default, 'quiet', 'panels'), `dark_bg` ('deep' #070707 default, 'black' #000, 'soft' #101010), `accent` (colour, #e5484d default). `theme.js` applies them as body classes and CSS variables on every page and follows changes live.
- Right-click → Live Sessions → **Move tab and go to** (user request): moves the tab(s) and switches to that window; a closed saved window gets the tab saved into it, then reopens.
- 1.6.1: `dark_bg` is a colour (#070707 default; old names are converted). Settings shows favourite swatches plus a colour picker for both the dark background and the accent. Settings and Help keep their own dark grey (the user disliked them black, 1.6.4); the chosen background applies to the panel, sidebar and full page only.
- 1.6.2: window buttons are line icons with tooltips (switch, reopen, move tab here, move tab and go). Move buttons are always shown in the panel and on hover in the sidebar and full page; on closed windows they save the tab into it (and reopen it, for the "and go" one).
- 1.6.3: in Firefox the icons drew invisibly and hover tooltips didn't show in the toolbar panel. Icons now carry their own size and stroke attributes; buttons use a Live Sessions tooltip (`#tip`, shown after ~0.5 s or on keyboard focus) instead of the browser's `title` tooltip.
- 1.7.0: settings `panel_size` (small 340px, medium 400px, large 520px wide; Firefox popups can't be drag-resized) and `density` ('compact' tightens rows in all views). The sidebar's own header (name and ✕) is Firefox's and can't be styled by the extension.
- 1.7.1: double-clicking an open window switches to it (user request); double-click renames only closed and stashed windows. Open windows are renamed from ⋯ or the panel's name box.
- 1.7.2: a computer folder with this computer's name is this computer's (left behind by a reinstall, which loses the stored folder id). On start-up and on renaming the computer, it's merged in: windows already here (same lsid or name) go to the Recycle bin, others move. ⋯ → "“X” is this computer…" does the same for a differently named folder. Other computers' copies of a window list only tabs this window lacks, folded until clicked (user found the duplicate list confusing).
- 1.7.3: every open view (sidebars in each window, toolbar panel, full page) stays current. The background broadcasts `lsChanged` after any request that changes things (from the right-click menu or another view); views also reload on changes to `ls:*` storage (closed unnamed windows, Recycle bin, closing times) and when they become visible again. Double-click is detected from two clicks on the same window header within 450 ms, because in Firefox the first click redraws the list and the real dblclick event is lost.
- 1.7.4 (user requests via side chat):
  - Containers: saved tabs carry their container name and reopen in it. Two paths lost it and now keep it: opening single tabs from a closed unnamed window (now `mirrorOpenLinks`, through the same restore code), and dragging tabs into a saved window (now saved by the background with their annotations).
  - Tabs dragged from Firefox's tab bar can be dropped on any window in the list, stashed ones included: the dragged tab is found among selected tabs by address, then moves or is saved and closed. The list scrolls when dragging near its edges.
  - Minimized windows have a teal dot (filled when named, ring when not); green stays for windows on screen, grey for unnamed. 1.7.5: they sit at the bottom of Open windows under a small "Minimized" label (a separate list looked like another section; user feedback).
  - Not doing whole-browser or periodic snapshots: the user only wanted live saving from Tab Session Manager.
- 1.7.6: after a reinstall Live Sessions' storage is empty, so it made a new computer folder with a made-up name ("Windows (c4a7)") and showed the old one as another computer (seen in the user's Waterfox profile). Now, on start-up it looks for this computer's old folder: one holding a window whose lsid (kept by Firefox with the window) belongs to a window open here, or, while the name is made up, one holding most of the named windows open here. It takes that folder back with its name; anything saved meanwhile moves in, and where both have a window the old folder's copy goes to the Recycle bin. The ⋯ menu item does the same.
- 1.7.7: fix: a tab dragged within the list opened twice. List drags also carry `text/uri-list`, so the tab-bar drop handler (1.7.4) handled them again after the list's own handler. It now ignores drags carrying a Live Sessions drag type or already handled.
- 1.7.8: moving tabs from the list between private and normal windows (Firefox won't move them) now opens copies in the target window and closes the originals, instead of showing an error.
- 1.7.10 (user requests; 1.7.9 was uploaded to AMO and cancelled, so its number is used up):
  - Right-click menu: Open sidebar (and the other items that open it) did nothing because the click handler awaited the lazily loaded stash menu first, and `sidebarAction.open()` needs the click's user-action context. Our own `ls*` items are now dispatched before anything is awaited.
  - Window clicks (sidebar and full page): the ▸ arrow shows or hides tabs; a click selects (highlights) the window; double-click or Enter switches to an open window or reopens a closed or stashed one. In the toolbar panel a single click does that. Rename moved to ⋯ and F2 (renames the focused or selected window; the handler cancels the key so it doesn't also toggle the sidebar). Double-click is still detected from two clicks within 450 ms.
  - Right-click → Live Sessions → Open sidebar is a toggle (`sidebarAction.toggle()`; the title reads Close sidebar while it's open in that window). Open full page stays as is; the other sidebar links ("Pick a date…", "See all in the sidebar") only open.
- 1.8.0 (user request: "improve it, in looks and how it handles things"; Claude chose the changes, keeping the chosen looks):
  - Undo: closing tabs or removing saved tabs from the list, and Close window, show a message with **Undo** (tabs and windows come back from Firefox's recently closed list via `sessions.restore`; saved tabs are re-created where they were). Messages float at the bottom, stay while the mouse is on them, and last 8 s when they can be undone.
  - Tabs: middle-click closes (as in the tab bar); a speaker button on tabs playing sound or muted toggles mute; a mark in the container's colour (open tabs by `cookieStoreId`, saved tabs by the container name kept in their title data); letter badges get a colour per site.
  - Search marks the matching text in window names, tab titles and sites. `/` focuses the search box.
  - Keyboard: ↑/↓/Home/End move through window headers and tab rows; → / ← show or hide tabs; ← on a tab goes to its window; Enter, Delete and Space work on tabs. Focus is kept across redraws.
  - ⋯ (bottom) → Expand all / Collapse all windows.
  - Look: tab counts as pills, menus with more padding and a separator above destructive items, dialogs and menus with soft shadows and a short pop-in, a magnifier in the search box, the selected window highlighted, the full page shows a line under the window name (tabs, state, other computers, last use) and a wider window list (300 px). Window headers have an accessible name.
- 1.9.0 (user request: the looks felt bland; they liked all four drafted directions and asked for all of them, and more, as a Look setting): five new looks, listed first in Settings → Look; One accent, Quiet and Soft panels stay (default unchanged, so a saved choice is kept).
  - **Aurora**: a glow of the accent colour (and a violet mixed from it) behind the top, glassy rounded window cards (header and tabs share one card), the current window lit with an accent gradient, glowing state dots, gradient + Window button.
  - **Window colours**: every window has a colour and a letter tile (colour picked from its name out of 9, or chosen with ⋯ → Window colour…, stored in `window_colors` in local storage by order key, so all views on this computer agree). A strip of tiles for the open windows sits under the search box (click to switch, + for a new window). The current window is filled with its colour; tabs hang off a rail in that colour. Stashed tiles are outlined, closed ones faded.
  - **Neon**: code font, square corners, black in dark mode, accent-coloured headings with a fading rule, glows on the current window, dots and messages; counts in [brackets].
  - **Roomy**: big section headings with "N windows · N tabs", bigger window names with a line under each ("5 tabs · open and saved"), a stack of the window's first three site icons instead of the count.
  - **Paper** (Claude's extra): warm paper colours (and a dark sepia), serif names and headings, italic accent section headings with a rule, dashed tab rails.
  - The extra parts (tiles, strip, line, site stack, section counts) are always rendered and hidden unless a look shows them.
- Right-click → Live Sessions → **Open toolbar panel** (user request): `browserAction.openPopup()`, called straight from the click like Open sidebar.
- 1.9.1 (user report: the Settings button does nothing; then a check of every control in a real browser):
  - **Settings opens as its own tab in the window you're in** (all Settings buttons). `runtime.openOptionsPage()` reuses any add-ons tab already open, even in another or a minimized window. Settings is still under the extension's Options in the add-ons manager too.
  - Help, Settings: go to the tab in this window if there is one; copies elsewhere close, unless that would close their window.
  - Fixed: the name window (right-click → Name, Duplicate as a saved window, New saved window, stash an unnamed window, Shift+Alt+N) opened blank; Restart, help links and shortcut buttons in Settings did nothing; picked window colours were wiped at start-up; Look, colour and size settings showed no saved tick.
  - `tests/wiring.test.mjs` guards against these.
- Top bar: search, + Window, + Private, sort. Bottom bar: Full page/Sidebar, ⋯, Settings, Help. Each list is wrapped in `.listBox` (boxed in Soft panels).

## 5. Facts about Winger (v2.13.0, checked 2026-12-08)
- Plain JavaScript, Manifest V2, background page.
- Window names are stored with `browser.sessions.setWindowValue(windowId, 'givenName', ...)` (see `name.js`). These survive only when Firefox itself restores the window.
- Stash/unstash code is in `background/stash*.js`. Reuse it where possible.
- `bookmarks` is an optional permission.

## 6. Design: live mirroring
Each named window maps to one bookmark folder. Tab opened, closed, moved or navigated -> folder updates (debounced).

Traps that must be handled:
1. **Closing a window must not empty its folder.** Closing fires tab-removal events; freeze the folder instead (check `isWindowClosing`). Also cover quitting Firefox.
2. **Startup must not overwrite saved data** with a half-restored window. Wait until restore has settled before syncing.
3. **Two devices** with a "School" window must not overwrite each other. Propose a scheme (e.g. a folder per device) and explain how I would open another device's window.
4. Duplicate window names and renames must not merge or orphan folders. Keep a stable ID, not just the name.
5. Never delete or rewrite bookmarks outside the extension's own root folder.
6. Private windows are never mirrored.
7. Windows recreated by hand are new windows to Firefox. If you suggest matching by tab URLs, ask me first.
8. Bookmarks do not keep pinned state, tab groups or containers. Tell me what would be lost and ask whether it matters.

## 7. Build order
1. Rename the extension, set a new `browser_specific_settings.gecko.id`, run it unchanged. The name must be clearly different from "Winger".
2. Mirror named windows to bookmark folders.
3. List closed windows from those folders and reopen in one click.
4. Show the tabs inside each window.
5. Full-page layout inspired by Tab Session Manager.

Finish and let me test each phase before starting the next.

## 8. Testing
- Use a **separate Firefox profile** so my real bookmarks are never at risk.
- Load through `about:debugging` -> This Firefox -> Load Temporary Add-on. A temporary add-on is removed on restart, so for restart tests (R4) use `web-ext run` with a persistent profile, or Firefox Developer Edition with a signed or unsigned install. Explain the steps to me.
- After each phase give me a short manual test checklist, including: close one window, quit and restore Firefox, rename a window, two windows with the same name.

## 9. Release
- No public store listing. Sign as **unlisted** on addons.mozilla.org to get an `.xpi` I install on each computer.
- Check current Mozilla requirements before signing (including the data collection declaration in the manifest).
- Bump the version number for each signed release.

## 10. How to work with me
- Keep answers short and explain why.
- Preserve existing Winger behaviour unless this spec changes it. Flag bug fixes as "BEHAVIOR CHANGE: bug fix".
- Ask before changing anything that may be intentional.
- No unrequested features; list ideas under "Suggestions".
- I'm planning to use GitHub for history: small commits, and ask before pushing.
