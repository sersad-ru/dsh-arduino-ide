# dsh-arduino-ide

A DeepSeek Harness plugin that lets an agent work in the Arduino IDE 2.x window
you already have open. Whatever project you open in the IDE is the project the
agent works with: nothing is configured per project, and the agent never needs
write access to your project folder.

Every change goes through the IDE itself — its editor buffers and its own save
command — so the tab you see and the file on disk never disagree.

The plugin is a DSH bundle: installing it adds both the MCP tools and the
`arduino-ide` skill that explains how to use them.

## Why through the IDE and not through the file system

The IDE does not watch files changed behind its back. If a tool writes
`src/Widget.h` directly while the IDE has that file open, the editor keeps
showing the old text, and your next Ctrl+S puts the old version back. Driving
the IDE's own buffers avoids that whole class of lost work.

It also means the agent's sandbox never has to be widened to your projects
folder: all file authority is the IDE's, which you started.

## Requirements

- Arduino IDE 2.x (verified against 2.3.11 on Ubuntu 24.04, Electron 30.1.2).
- The IDE must be started with `--remote-debugging-port=9222`.
- DeepSeek Harness with the plugin manager. DeepSeek Harness itself requires
  Node.js 24.9 or newer; the MCP server alone would run on 20.19.

A step-by-step guide for setting this up on Ubuntu and Windows, including the
launcher flag for each platform, is in [docs/SETUP.md](docs/SETUP.md).

## 1. Start the IDE with the debugging port

The desktop launcher must carry the flag. For a user-local launcher, the `Exec`
line becomes:

```ini
Exec=/home/USER/Arduino2/arduino-ide --remote-debugging-port=9222
```

The file is `~/.local/share/applications/arduino-arduinoide2.desktop` on Linux.
If you start the IDE from a terminal instead:

```bash
./arduino-ide --remote-debugging-port=9222
```

The port listens on `127.0.0.1` only. While the IDE is open, any local process
can drive that window — that is the price of connecting to a live UI. Close the
IDE when you do not need it.

## 2. Install the plugin

In DeepSeek Harness open **Plugins** and use **Add plugin**, then enter either:

- the GitHub address: `https://github.com/sersad-ru/dsh-arduino-ide`
- or a local clone: `/path/to/dsh-arduino-ide`

DSH installs the package and its dependencies with pnpm, so no separate
`npm install` is needed. Enable the bundle if it arrives switched off. The
agent gets the tools and the skill in every session of that profile after the
bundle applies.

Set `DSH_MCP_ARDUINO_IDE=0` in the DSH process to keep the bundle but run
without the MCP server, for example on a machine with no Arduino IDE.

### Command line alternative

`dsh plugin` forwards its arguments to pnpm in the profile directory, so it needs
the profile that should receive the plugin:

```bash
dsh plugin --profile web add https://github.com/sersad-ru/dsh-arduino-ide
```

Or from a local clone, which is what you want while developing the plugin:

```bash
git clone https://github.com/sersad-ru/dsh-arduino-ide
dsh plugin --profile web add /path/to/dsh-arduino-ide
```

The command line installs the package but does not select it as a bundle; open
**Plugins** and enable it afterwards.

## 3. Check it works

Ask the agent to call `ide_status`. It should report the project root and sketch
name of the window you have open. If it says the IDE is unreachable, the flag
from step 1 is missing or the IDE is closed.

## Tools

| Tool | Use it for |
|---|---|
| `ide_status` | Is the IDE reachable, which project is open |
| `ide_open_project` | Project root, sketch name, open files, explorer tree |
| `ide_get_selection` | Text you selected with the mouse |
| `ide_replace_selection` | Replace that selection and save |
| `ide_read_file` | Read a project file through its editor |
| `ide_write_file` | Replace a whole file |
| `ide_edit` | Replace one fragment by `find` or an explicit range |
| `ide_create_file` | Create a file via the IDE dialog, optionally with content |
| `ide_open_file` | Open a file in a tab |
| `ide_save_all` | Save every modified editor |
| `ide_verify` | Compile through the IDE, return parsed diagnostics |
| `ide_problems` | Read the last build's errors without rebuilding |
| `ide_update_check` | Installed vs published version, and how this copy updates |
| `ide_upload` | Flash the board (only on explicit request) |

File paths are always relative to the project root, for example `src/Widget.h`.

## Compiler errors

`ide_verify` and `ide_problems` return diagnostics, not just text:

```json
{
  "summary": {
    "success": false,
    "counts": { "fatal error": 0, "error": 2, "warning": 1, "note": 0 },
    "files": ["/path/to/src/widget.cpp"],
    "items": [
      {
        "file": "/path/to/src/widget.cpp",
        "line": 4,
        "column": 11,
        "severity": "error",
        "message": "invalid conversion from 'const char*' to 'int' [-fpermissive]",
        "code": "-fpermissive",
        "context": "  int x = \"not a number\";"
      }
    ],
    "truncated": 0
  },
  "failure": null
}
```

`failure` names build failures that are not compiler diagnostics, for example
`no-board-selected` when the IDE has no board chosen and the build never ran.

Two details matter here:

- **The Problems view stays empty.** Arduino IDE 2.x does not publish compiler
  errors as editor markers; Monaco reports zero markers even after a failed
  build. The Output transcript is the only source, which is why the plugin
  parses it.
- **The Output panel is virtualised.** Its DOM holds only the lines currently
  rendered, so reading `innerText` loses everything scrolled out of view — in
  testing that dropped every diagnostic. The full transcript lives in the
  panel's Monaco model (`output:/Arduino`), and that is what the plugin reads.

`ide_problems` returns the last build, whatever it was. After a file changes,
those diagnostics are stale: use `ide_verify` for current errors.

## Keeping it current

The plugin drives another application's UI, so it will need maintenance: fixes
for its own bugs, and adjustments when an Arduino IDE release changes the dialog
or editor internals. Ask the agent to call `ide_update_check` to see whether a
newer release exists.

That tool also reports **how this copy can be updated**, because DSH has three
different cases and the install form decides which one applies:

| Installed as | DSH update |
|---|---|
| registry package (`dsh-arduino-ide@1.0.0`) | Lists newer versions and updates in place |
| Git pinned to a full commit (`...#<40-hex>`) | Updates to a commit you name; a branch or tag name is refused |
| Git without a pinned commit (`github:sersad-ru/dsh-arduino-ide`, `#main`) | No update offered; reinstall from the new commit |
| local directory (`link:/path`, **Add plugin** with a path) | No update offered; replace the checkout |

A GitHub address entered as-is falls into the third row: it installs fine and
`ide_update_check` reports new versions, but updating means reinstalling.

That is a practical choice, not a defect to work around. Pinning every release
to a commit makes the *user* responsible for finding and pasting each hash,
which is more work than reinstalling — and DSH already records the dependency,
so `Plugins ▸ Add plugin` with the same address installs the new HEAD. For a
plugin installed from a path within the same machine, no update path exists at
all; replace the checkout and restart DSH.

The version is read from `package.json`, so bumping `version` in the repository
is all a release needs; `ide_status` and `ide_update_check` both report it.
`ide_status` also reports the Arduino IDE version, which is what to quote when
reporting a compatibility problem.

## How it works

The IDE is a Theia application on Electron. With `--remote-debugging-port` it
publishes its renderer over the Chrome DevTools Protocol, where:

- **Monaco** holds every open file. The plugin reads buffers and selections
  from it and applies edits through `executeEdits`.
- **Theia's `CommandService`** provides `core.save`, `file-search.openFile`,
  `file.newFile`, `arduino-verify-sketch` and `arduino-upload-sketch`.
- **The New file dialog** is the only way a file is created, so the IDE
  registers it exactly as a manual creation does.

The project root comes from the URL hash (`#/path/to/Sketch`), which is how the
workbench addresses the workspace.

### The New file dialog, and why its base matters

The dialog is rooted at the directory of the **active editor**, not at the
project root, and the IDE remembers the last directory used during the session.
So `src/Widget.h` typed while a file in `src` is active creates
`src/src/Widget.h` — this is the "file lands in the wrong place" behaviour you
may have seen.

`ide_create_file` therefore opens the sketch `.ino` first (making the project
root the base), and only then passes the path relative to the root. The dialog
rejects absolute paths and `..`, accepts subdirectories, and re-renders itself
when text is typed — which detaches a previously captured OK button. The plugin
re-queries the dialog after typing instead of clicking a stale element.

## Deliberately not supported

- Starting or restarting the IDE, and changing board or port.
- Serial monitor access.
- Anything requiring the Electron main process (`--inspect`). The renderer
  protocol is enough, and an open Node inspector would allow arbitrary code
  execution on the machine.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `Cannot reach Arduino IDE at http://127.0.0.1:9222` | The IDE is closed, or started without the flag. Start it from the launcher. |
| `exposes no debuggable window yet` | The IDE is still loading. Retry in a few seconds. |
| `The New file dialog did not appear` | A dialog may be stuck, or the IDE version changed its markup. Check the IDE window; the dialog title is matched in Russian and English. |
| `The IDE did not accept the file name` | The name is outside the dialog's base directory, or the IDE rejects it. |
| `File already exists` | Pass `overwrite: true`, or use `ide_write_file`. |
| Verify reports a missing FQBN | Pick a board in the IDE; the plugin does not set one. `failure.kind` is `no-board-selected`. |
| Diagnostics look stale | `ide_problems` reads the last build. Use `ide_verify` after changing files. |
| Plugin installs but tools are missing | Enable the bundle in **Plugins**; a bundle can arrive switched off. |

## Layout

```
index.js            MCP server entry (stdio)
lib/cdp.js          Chrome DevTools Protocol client for the IDE window
lib/workbench.js    editor, dialog, build operations
lib/diagnostics.js  build transcript → structured diagnostics
lib/skills.js       publishes skills/arduino-ide/SKILL.md as a DSH skill
skills/arduino-ide  the agent-facing skill
cordis.patch.yml    bundle patch: skill provider + MCP server rows
locale/             plugin title and description
docs/               plugin detail page
```

## Version note

The integration depends on Theia/Monaco internals that the IDE does not
guarantee. It was verified against Arduino IDE 2.3.11. If an update changes the
New file dialog, `lib/workbench.js` is where the selectors live: dialog title,
`input.theia-input`, the OK button text, and the explorer's `.theia-TreeNode`.

## License

MIT.
