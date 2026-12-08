---
name: arduino-ide
description: Use when the user asks to work with code in a running Arduino IDE 2.x project — create a new .h/.cpp, write a class, rewrite a fragment they selected with the mouse, read the open project, or compile/upload in the IDE. Covers the ide_status / ide_create_file / ide_get_selection / ide_replace_selection / ide_edit / ide_verify tools of the arduino-ide MCP server and the traps of driving the IDE through Chrome DevTools.
---

# Arduino IDE 2.x through its own window

## Overview

The agent drives the Arduino IDE 2.x window the user already has open, through the Chrome DevTools Protocol. Any project the user opens in the IDE is the project the agent works with: nothing is configured per project, and the agent never needs write access to the project folder itself.

Everything that changes a file goes through the IDE: its editor buffers and its own `core.save`. Never write project files with shell redirection or a filesystem tool. The IDE does not notice files changed behind its back and keeps showing the old text in the open tab, so the user would silently lose the agent's work — or overwrite it.

## Before the first call

1. Call `ide_status`. It reports whether the IDE is reachable and which project is open.
   - "Cannot reach Arduino IDE at http://127.0.0.1:9222" means the IDE is not running, or was started without the flag. Ask the user to start it from the desktop launcher (the shortcut carries `--remote-debugging-port=9222`), or close it and start it again from the launcher. Do not try to start the IDE yourself: the agent's sandbox cannot write the IDE's config directories, and two IDE instances conflict over one window.
   - "exposes no debuggable window yet" means the IDE is still loading. Wait a few seconds and call again.
2. Report the project root and sketch name back to the user in your first reply, so they can confirm it is the project they meant.

## Rules

1. Create files only with `ide_create_file`. It uses the IDE's own New file dialog, which registers the file in the project exactly as a manual creation does. Do not create files with `bash` or a write tool.
2. Pass paths **relative to the project root**, e.g. `src/Widget.h`. A bare name goes to the sketch root, which is usually wrong in this user's projects: the `.ino` stays in the root and everything else lives in `src/`.
3. Write content in the same call as the creation (`content` argument) rather than creating an empty file and writing afterwards.
4. To change a small part of a file, prefer `ide_edit` with `find`: it replaces one exact fragment and reports `previousText`, so you can show the user what changed. Use `ide_write_file` only for a whole-file rewrite.
5. When the user says "this fragment", "the selected", or "what I highlighted", use `ide_get_selection`. It returns the selected text with its path and range. If `empty: true`, nothing is selected: say so, and offer either to work from a `find` fragment or ask them to select text, instead of guessing a fragment from the caret position.
6. After any edit, state which file changed and what changed. `ide_edit`, `ide_write_file` and `ide_replace_selection` save by default, so the IDE tab and the file on disk stay in sync.
7. Compile with `ide_verify` when the user asks, or when a change must be checked. The board and port are whatever the user selected in the IDE; if `summary.failure.kind` is `no-board-selected`, ask the user to pick a board in the IDE instead of setting one yourself.
8. To explain errors the user is looking at right now, use `ide_problems`: it reads the build that is already in the Output panel without recompiling. It is the **last** build, so if any file changed since then, call `ide_verify` instead — otherwise you will discuss errors that no longer exist.
9. Never call `ide_upload` unless the user explicitly asks to flash the board.

## Explaining compiler errors

This is one of the most common requests, so treat the diagnostics as data, not as text to read aloud.

1. Read `summary` first. If `summary.success` is true, say the sketch compiles and mention warnings only if they matter for the task.
2. If `failure` is set, explain that instead: `no-board-selected` means the build never started, and no amount of code reading will help until the user picks a board.
3. For each `items` entry you use, refer to it by `file:line:column`, quote the message, and look at `context` — the echoed source line usually makes the cause obvious. Open the file with `ide_read_file` when you need the surrounding code, and note that `file` is an absolute path while `ide_read_file` takes a project-relative one.
4. Group related errors instead of listing them one by one. A single cause often produces several messages (a missing include yields a cascade); find the first one and explain the cascade.
5. Warnings are not failures: `summary.success` stays true with warnings present. Report them separately from errors.
6. When you propose a fix, apply it with `ide_edit` (precise `find`) or `ide_replace_selection`, then call `ide_verify` to prove the error is gone. Do not claim a fix works without recompiling.

### What the diagnostics do not give you

- No link to the Problems panel: Arduino IDE 2.x never populates it for compiler errors, and Monaco reports zero markers even after a failed build. The Output transcript is the only source; do not look for markers or an "Problems" API.
- No severity filtering beyond the compiler's own words (`error`, `warning`, `note`).
- Long message tails may be joined imperfectly when the panel wrapped them; if a message looks truncated, re-run `ide_verify` and read the tail of `output` yourself.

## Traps that cost time

- **The New file dialog is rooted at the active editor's directory, not at the project root.** `ide_create_file` anchors it by opening the sketch `.ino` first, so the path you pass is always relative to the project root. Do not hand-write a dialog interaction that skips this anchoring: with a `src` file active, `src/Widget.h` silently becomes `src/src/Widget.h`.
- **The dialog rejects absolute paths and `..`.** Only names inside its base directory are accepted.
- **Typing into the dialog re-renders it**, so a button element captured before the input event is detached and its click does nothing. `ide_create_file` re-queries the dialog after typing; a reimplementation must do the same.
- **Dialogs stack.** A dialog left open by a failed attempt steals the input of the next one. `ide_create_file` cancels leftovers first.
- **Opening a tab is not instant.** The editor model appears a moment after the open command. `ide_open_file` waits for it; a script that calls Monaco straight after the command sees `null`.
- **The IDE keeps many hidden editors** (debug inputs, previews, every open tab). Pick the visible one: check `getBoundingClientRect()` and `hasTextFocus()`. The first editor in `getEditors()` is usually the wrong one.
- **Selection replacement is literal.** Replacing a selection of `void draw` with `void draw(int x);` leaves the original `();` behind. Show the matched text first, and prefer replacing a whole statement.
- **The project tree is not an API.** `ide_open_project` reads the explorer DOM; if `treeFound` is false the sidebar is collapsed, and the file list is approximate. Use it for orientation, not for correctness.
- **Do not trust the IDE title bar for the sketch name.** It shows the active file as well (`Fresh - helper.h`), so the name after a dash is the open tab, not the sketch.
- **The Output panel is virtualised.** Its DOM holds only the visible lines, so scraping `innerText` silently loses diagnostics that are scrolled out of view. The server reads the panel's Monaco model (`output:/Arduino`) instead; do not replace that with DOM scraping.
- **Build failures without diagnostics are the norm** when no board is selected. Check `failure` before hunting for `file:line` entries that are not there.

## Updates and compatibility

When the user reports a tool failing after an Arduino IDE update, or asks whether a fix exists, call `ide_update_check`.

1. `ide_status` also reports `plugin.version` and `ide.version`. Quote both: a fix may target an IDE version, and the internals this plugin drives are not a stable API.
2. `ide_update_check` reports the installed version, the version the repository publishes, and — importantly — **how this copy can be updated**, because DSH has three cases:
   - installed from a package registry: DSH lists newer versions and updates in place;
   - installed from a Git commit (a full 40-character hash): DSH updates only to a commit the user names, so give the hash, not a branch name;
   - installed from a Git address without a pinned commit, or from a local directory: DSH cannot update it, and the plugin must be reinstalled.
3. Pass `checkRemote: false` when the machine is offline or behind a proxy, to get the install-form verdict without waiting for a timeout.
4. If the published version equals the installed one, say so and look for the real cause instead of suggesting an update.

Never invent a version number or a commit hash. If the lookup is unavailable, report `latest.reason` and say the check could not be completed.

## What is deliberately not supported

- Starting or restarting the IDE (see above).
- Changing the selected board or port.
- Serial monitor access.
- Anything that needs the Electron main process: the server speaks only the renderer protocol, so it needs no `--inspect` flag. Adding that flag would expose arbitrary code execution on the machine for little gain.

## Tool summary

| Tool | Use it for |
|---|---|
| `ide_status` | Is the IDE reachable, which project is open |
| `ide_open_project` | Project root, sketch name, open files, explorer tree |
| `ide_get_selection` | Text the user selected with the mouse |
| `ide_replace_selection` | Replace that selection and save |
| `ide_read_file` | Read a project file through its editor |
| `ide_write_file` | Replace a whole file |
| `ide_edit` | Replace one fragment by `find` or an explicit range |
| `ide_create_file` | Create a file (dialog), optionally with content |
| `ide_open_file` | Open a file in a tab |
| `ide_save_all` | Save every modified editor |
| `ide_verify` | Compile and get parsed diagnostics |
| `ide_problems` | Last build's errors, without rebuilding |
| `ide_update_check` | Installed vs published version, and how this copy updates |
| `ide_upload` | Flash the board (only on explicit request) |

## When the IDE tools are unavailable

If the MCP server is not configured in this profile, say so plainly instead of trying to reproduce the CDP calls by hand: the recipe is in the project's `README.md`, and the user has to register the server. Working around it by writing files directly would produce exactly the stale-tab problem this setup exists to avoid.
