# Live Sessions

**A live window and tab manager for Firefox.** Name a window and it is saved as a bookmark folder automatically: every tab you open, close or move is kept up to date. Close it, restart Firefox, or switch computers, and it's still there, ready to reopen in one click.

Live Sessions is built on [Winger](https://github.com/l10nelw/winger) by Lionel W and keeps its window naming and switching.

## Features

- **Named windows**: name, find and switch between windows from a quick panel (<kbd>F1</kbd>), and move tabs between them.
- **Always saved**: every named window is mirrored to `Live Sessions / <computer> / <window>`. The Live Sessions folder starts in Other Bookmarks, but you can move it anywhere. There's no save button and no "live update" switch.
- **Right-click menu** on tabs, pages and links: move tabs to any window (open or saved), open links in a window, name, stash or duplicate the window, reopen saved windows, open the sidebar.
- **Safety nets**: version history for each saved window, a Recycle bin (30 days by default, up to 365), and backup export/import.
- **Keyboard shortcuts** to find, name and stash windows; a green ✓ on the toolbar button when a window is saved.
- **Merge and tidy**: merge any windows (open or saved) into one; add tabs a window has on another computer; close duplicate tabs.
- **Toolbar panel, sidebar and full page are one tool in three sizes**: the panel adds a strip to name, stash or tidy the window you're in; everything else works the same in all three.
- **Import old sessions**: drop folders from Winger, Tab Stash or anywhere into Live Sessions; they show under **Needs setup** until you name them.
- **Recognised after restart**: a restored window reconnects to its own folder, even if two windows share a name.
- **Tab manager** in the sidebar (<kbd>F2</kbd>) or as a full page: see every tab in every window, open and closed. Click to go to a tab, close tabs, drag them between windows, search everything, and reopen closed windows. Everything the toolbar panel does is there too: new windows, renaming, stashing, moving tabs, settings and help. Drag windows to order them, or sort by name, recent use or tab count.
- **Copies**: open a saved or stashed window as an unsaved window, or duplicate an open window, with or without a name. The original is left alone.
- **Stashed vs Closed**: every closed window (named or not) is kept under *Closed windows* for 14 days after you last use it, then goes to the Recycle bin. Unnamed closed windows and the Recycle bin stay out of your bookmarks. Closed, stashed and Recycle bin keep times are set in days (0–365). **Stash** a window to keep it for good, with an optional note, or **snooze** it until a time so it reopens by itself. Drag the list headings into any order (Stashed first by default). A window you stash stays a stash window: close it again later and it goes back to Stashed, until you switch that off in its ⋯ menu.
- **Looks**: One accent (pick the colour), Quiet or Soft panels, and pure, deep or soft black for dark mode, all in Settings. Search, + Window and sort at the top; everything else in a bar at the bottom.
- **Select several windows** (tick box, Ctrl+click, Shift+click) and open, stash, move, merge, close or delete them together.
- **Syncs with Firefox Sync**: each computer saves to its own folder, so computers never overwrite each other. The manager shows windows from all your computers together. On Android, browse the same folders under Bookmarks.
- **Keeps the details**: pinned tabs, tab groups, muted tabs and containers come back when you reopen a window.

## Install

Live Sessions isn't on the Firefox Add-ons store. It's distributed as a signed `.xpi` file:

1. Download the latest `.xpi` from this repository's Releases page.
2. Open it in Firefox (drag it onto a Firefox window, or use Add-ons and themes &rarr; ⚙ &rarr; *Install Add-on From File*).
3. In Firefox Settings &rarr; General, turn on **Open previous windows and tabs**.

On each computer, give the computer its own name in Live Sessions Settings &rarr; *Live mirroring*.

## Development

Requirements: Firefox and [Node.js](https://nodejs.org/) (for Mozilla's `web-ext` tool).

```sh
# Run in a test profile so your real bookmarks are never touched
npx web-ext run --firefox-profile="LiveSessions-Test" --keep-profile-changes

# Check the extension for problems
npx web-ext lint

# Automated tests for the bookmark mirroring (fake browser API, ~30 s)
node tests/mirror.test.mjs
```

For a quick check, load `manifest.json` in `about:debugging` &rarr; *This Firefox* &rarr; *Load Temporary Add-on*. A temporary add-on is removed when Firefox closes, so use `web-ext run` to test restarts.

`tests/manager.harness.html` shows the tab manager with fake data in any browser. Serve the repository folder over http (e.g. `python -m http.server`) and open `/tests/manager.harness.html`, or add `#page` for the full-page layout.

### Where things are

| Path | What it does |
|---|---|
| `background/mirror.js` | Saves named windows to bookmark folders, recognises restored windows, reopens closed ones |
| `manager/` | The tab manager (sidebar and full page) |
| `popup/` | The toolbar panel: `panel.html` runs the manager (`manager/manager.js`) in compact mode |
| `background/stash*.js` | Winger's stash feature and the bookmark-title annotations (pinned, groups, containers) |
| `page/` | Help, Settings and placeholder pages |
| `SPEC.md` | Goals, requirements and every design decision |

### Code conventions (inherited from Winger)

- `active` tabs are "focused"; `highlighted` tabs are "selected".
- Variables and functions are camelCased; classes, modules and namespace objects are PascalCased; hardcoded constants are UPPER_SNAKE_CASED; storage keys are lower_snake_cased.
- Arrays are plural, objects singular. Grouping objects end in `Dict`, Maps in `Map`, Sets in `Set`. Booleans start with `is`/`has`.
- DOM nodes are prefixed with `$`. Expando properties on built-in objects are prefixed with `_` (or `$` for DOM nodes).

## License

GPL-3.0, the same as Winger. See [LICENSE](LICENSE). Original Winger code © Lionel W.
