<p align="center">
  <img src="icons/live-sessions.svg" alt="Live Sessions icon" width="96" height="96">
</p>

<h1 align="center">Live Sessions</h1>

<p align="center">
  Named Firefox windows that save themselves as bookmarks.
</p>

<p align="center">
  <img alt="Firefox 140+" src="https://img.shields.io/badge/Firefox-140%2B-FF7139?logo=firefoxbrowser&logoColor=white">
  <img alt="License: GPL-3.0" src="https://img.shields.io/badge/license-GPL--3.0-blue">
</p>

---

Give a window a name and Live Sessions keeps a bookmark folder in step with it. Tabs you open, close or move are saved as you go, with no save button. Close the window, restart Firefox or switch to another computer, and the window is ready to reopen as you left it.

Live Sessions is built on [Winger](https://github.com/l10nelw/winger) by Lionel W, and keeps Winger's window naming and switching.

## Features

### Saving

- Each named window is mirrored to `Live Sessions / <computer> / <window>` in your bookmarks. The folder starts in Other Bookmarks and can be moved anywhere.
- Restored windows reconnect to their own folder after a restart, even when two windows share a name.
- Pinned tabs, tab groups, muted tabs and containers are kept.
- Each saved window has a version history, and the whole collection can be exported and imported as a backup.

### Managing windows

The toolbar panel (<kbd>F1</kbd>), the sidebar (<kbd>F2</kbd>) and the full page are the same tab manager at three sizes.

- See every tab in every window, open or closed, and search across all of them.
- Switch to a window, drag tabs between windows, or move the current tab to another window with or without going along.
- Select several windows to open, stash, merge, close or delete them together.
- Duplicate a window, open a saved window as an unsaved copy, merge windows, and close duplicate tabs.
- Right-click any tab, page or link for the same actions.

### Closed, stashed and deleted windows

| List | What goes there | How long it stays |
|---|---|---|
| Closed windows | Windows you close, named or not | 14 days after last use by default |
| Stashed windows | Windows you put away on purpose | Until you delete them, unless you set a limit |
| Recycle bin | Deleted and expired windows | 30 days by default |

All three limits can be set from 0 to 365 days. A stashed window can carry a note and can be snoozed until a set time, when it reopens by itself. Unnamed closed windows and the Recycle bin are kept on your computer and never added to your bookmarks.

### Sync

With Firefox Sync, each computer saves to its own folder, so computers never overwrite each other's windows. The manager lists windows from all your computers together. On Android, the same folders are available under Bookmarks.

### Appearance

Choose between three looks (One accent, Quiet and Soft panels), an accent colour, and the background colour used in dark mode.

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| <kbd>F1</kbd> | Open the toolbar panel |
| <kbd>F2</kbd> | Open or close the sidebar |
| <kbd>Alt</kbd>+<kbd>Q</kbd> / <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>Q</kbd> | Switch to the next or previous window |
| <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>F</kbd> | Find a window, open or saved |
| <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>N</kbd> | Name or rename the current window |
| <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>S</kbd> | Stash the current window |

Shortcuts can be changed in Firefox under Add-ons and themes, ⚙, Manage Extension Shortcuts.

## Installation

Live Sessions is distributed as a signed `.xpi` file rather than through the Firefox Add-ons store.

1. Download the latest `.xpi` from the [Releases](https://github.com/Tendodeku/Live-Sessions/releases) page.
2. Open it in Firefox, either by dragging it onto a window or from Add-ons and themes, ⚙, Install Add-on From File.
3. In Firefox Settings, under General, turn on **Open previous windows and tabs**.

If you use more than one computer, give each one its own name in the Live Sessions settings under Live mirroring.

## Development

You need Firefox and [Node.js](https://nodejs.org/), which provides Mozilla's `web-ext` tool.

```sh
# Run in a separate test profile so your own bookmarks are never touched
npx web-ext run --firefox-profile="LiveSessions-Test" --keep-profile-changes

# Check the extension for problems
npx web-ext lint

# Run the bookmark-mirroring tests (fake browser API, about 30 seconds)
node tests/mirror.test.mjs
```

For a quick check, load `manifest.json` from `about:debugging`, This Firefox, Load Temporary Add-on. Temporary add-ons are removed when Firefox closes, so use `web-ext run` to test restarts.

`tests/manager.harness.html` shows the tab manager with sample data in any browser. Serve the repository over HTTP (for example with `python -m http.server`) and open `/tests/manager.harness.html`. Add `#page` for the full-page layout or `?panel` for the toolbar panel.

### Project layout

| Path | Contents |
|---|---|
| `background/mirror.js` | Bookmark mirroring, window recognition after restart, reopening |
| `background/history.js` | Version history, Recycle bin and closed-window records |
| `manager/` | The tab manager used by the sidebar, full page and toolbar panel |
| `popup/panel.html` | Toolbar panel, which runs the manager in compact mode |
| `page/` | Settings, Help and placeholder pages |
| `tests/` | Automated tests and the visual test page |
| `SPEC.md` | Requirements and design decisions |

### Code conventions

These follow Winger's conventions.

- `active` tabs are called focused; `highlighted` tabs are called selected.
- Variables and functions use camelCase; classes, modules and namespace objects use PascalCase; constants use UPPER_SNAKE_CASE; storage keys use lower_snake_case.
- Arrays have plural names and objects singular ones. Grouping objects end in `Dict`, Maps in `Map` and Sets in `Set`. Booleans start with `is` or `has`.
- DOM nodes are prefixed with `$`.

## License

Live Sessions is licensed under the [GNU General Public License v3.0](LICENSE), the same license as Winger. Original Winger code © Lionel W.
