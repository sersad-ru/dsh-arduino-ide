/**
 * High-level operations on a running Arduino IDE 2.x window.
 *
 * Every function here runs inside the IDE's renderer and uses the same
 * services the IDE's own UI uses:
 *   - Monaco for reading buffers, selections and applying edits;
 *   - Theia's CommandService for `core.save`, opening files, building;
 *   - the IDE's own dialogs for creating files, so that new files are
 *     registered in the project exactly as when a user creates them.
 *
 * Nothing here writes to disk directly. That is deliberate: the IDE does not
 * reload files changed behind its back, so a file written from outside would
 * leave the open editor showing stale text.
 */

import { IdeError } from './cdp.js';
import { parseCompilerOutput, summariseDiagnostics, classifyBuildFailure } from './diagnostics.js';

/**
 * Page-side helper source. It resolves the Theia services we need and exposes
 * them as `window.__aide`. Kept as a single string so it can be prepended to
 * every evaluation without duplicating logic.
 */
const PAGE_HELPERS = `
  const container = window.theia?.container;
  if (!container) throw new Error('Arduino IDE frontend is not ready (no Theia container).');

  const bindings = [];
  const dict = container._bindingDictionary;
  const collect = (m) => { for (const [k, v] of m) bindings.push([k, v]); };
  if (dict instanceof Map) collect(dict);
  else if (dict?._map instanceof Map) collect(dict._map);
  else if (dict?.map instanceof Map) collect(dict.map);

  const serviceByName = (name) => {
    for (const [key] of bindings) {
      if (String(key?.description ?? '') === name) {
        return container.get(key);
      }
    }
    return undefined;
  };

  const commands = serviceByName('CommandService');
  if (!commands) throw new Error('Theia CommandService is unavailable.');

  const monacoApi = window.monaco;
  if (!monacoApi?.editor) throw new Error('Monaco editor API is unavailable.');
`;

/** Wrap page code with the shared helper prologue into one expression. */
const expression = (body) => `(async () => {${PAGE_HELPERS}${body}})()`;

/** Normalise a path for comparisons: forward slashes, no trailing slash. */
export function normalisePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return '';
  let path = value.trim().replace(/\\/g, '/');
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
  return path;
}

/**
 * Join a project-relative path onto the project root, refusing escapes.
 * Used for `write_file`/`read_file` style arguments.
 */
export function resolveInProject(root, relative, { allowEmpty = false } = {}) {
  const cleanRoot = normalisePath(root);
  if (!cleanRoot) throw new IdeError('The IDE reports no open project.');
  const value = normalisePath(relative);
  if (!value) {
    if (allowEmpty) return cleanRoot;
    throw new IdeError('A file path is required.');
  }
  if (value.startsWith('/') || /^[a-zA-Z]:\//.test(value)) {
    throw new IdeError(`Expected a path relative to the project, got an absolute path: ${relative}`);
  }
  const combined = normalisePath(`${cleanRoot}/${value}`);
  if (combined !== cleanRoot && !combined.startsWith(`${cleanRoot}/`)) {
    throw new IdeError(`Path escapes the project: ${relative}`);
  }
  return combined;
}

export class IdeWorkbench {
  constructor(connection) {
    this.connection = connection;
    this.createDialogTimeoutMs = 8000;
  }

  /** Evaluate page code with the shared helper prologue. */
  evaluate(body, options) {
    return this.connection.evaluate(expression(body), options);
  }

  /**
   * The project currently open in the IDE.
   *
   * The IDE keeps the sketch folder in the URL hash (`#/path/to/Sketch`), which
   * is how the workbench addresses the workspace, so it is the authoritative
   * answer to "which project am I working with".
   */
  /**
   * The Arduino IDE version the window belongs to.
   *
   * The window title ends with it (`Sketch | Arduino IDE 2.3.11`), which is the
   * cheapest reliable source. The plugin reports it because a fix may be tied
   * to an IDE version: the dialog and editor internals this integration drives
   * are not a stable API.
   */
  async getIdeVersion() {
    return this.connection.evaluate(
      `(async () => {
        const title = document.title || '';
        // The backslash is doubled: this string is interpolated in Node before
        // it reaches the page, where a single \\s would collapse to "s".
        const match = /Arduino IDE\\s+([0-9][0-9.]*)/.exec(title);
        return match ? match[1] : null;
      })()`
    );
  }

  async getProject() {
    const project = await this.connection.evaluate(
      `(async () => {
        const hash = window.location.hash || '';
        // The IDE stores the sketch folder as the route: '#/tmp/Demo'.
        // Strip only the '#', keep the leading slash of the path.
        const root = decodeURIComponent(hash.replace(/^#/, ''));
        const title = document.title || '';
        const sketchName = title.split('|')[0].trim();
        const models = window.monaco?.editor?.getModels?.() ?? [];
        const openFiles = models
          .map((model) => model.uri)
          .filter((uri) => uri && uri.scheme === 'file')
          .map((uri) => uri.path)
          .filter((path) => !/\\/keymaps\\.json$|Language Server|ICodeEditor/.test(path));
        return { root, sketchName, openFiles: [...new Set(openFiles)] };
      })()`
    );
    if (!project?.root) {
      throw new IdeError('No project is open in the Arduino IDE.');
    }
    return {
      root: normalisePath(project.root),
      sketchName: project.sketchName || '',
      openFiles: project.openFiles ?? [],
    };
  }

  /** Open a file in an editor tab, loading it from disk if needed. */
  async openFile(absolutePath) {
    const path = normalisePath(absolutePath);
    const result = await this.evaluate(`
      const uri = monacoApi.Uri.file(${JSON.stringify(path)});
      try {
        await commands.executeCommand('file-search.openFile', uri);
      } catch (error) {
        throw new Error('Cannot open ' + ${JSON.stringify(path)} + ': ' + error.message);
      }
      return { uri: uri.toString() };
    `);

    // Opening a tab does not create the editor model synchronously; loading the
    // text from disk happens afterwards. Wait for the model before reporting
    // success, otherwise an immediate read or write sees nothing.
    const ready = await this.waitFor(`
      const uri = monacoApi.Uri.file(${JSON.stringify(path)});
      return Boolean(monacoApi.editor.getModel(uri));
    `, { timeoutMs: 10000, intervalMs: 120 });

    if (!ready) {
      throw new IdeError(`The IDE did not open the file: ${path}`);
    }
    return { ...result, opened: true };
  }

  /**
   * Read a file through its editor model.
   *
   * Opening the file first means the model exists in the IDE and the content we
   * return is exactly what the user sees.
   */
  async readFile(absolutePath) {
    const path = normalisePath(absolutePath);
    await this.openFile(path);
    return this.evaluate(`
      const uri = monacoApi.Uri.file(${JSON.stringify(path)});
      const model = monacoApi.editor.getModel(uri);
      if (!model) throw new Error('File is not open in the IDE: ' + ${JSON.stringify(path)});
      return {
        path: ${JSON.stringify(path)},
        language: model.getLanguageId(),
        lineCount: model.getLineCount(),
        content: model.getValue(),
        isDirty: model.isDirty?.() ?? false,
      };
    `);
  }

  /**
   * List the files of the open project.
   *
   * The IDE does not expose a file-listing API to the frontend, so the project
   * tree in the explorer is read after making sure it is visible.
   */
  async listFiles() {
    const project = await this.getProject();
    const listing = await this.evaluate(`
      const tryCommand = async (id) => { try { await commands.executeCommand(id); } catch { /* optional */ } };
      await tryCommand('fileNavigator:toggle');
      await new Promise((resolve) => setTimeout(resolve, 600));

      const rows = [];
      // The explorer renders one TreeContainer per view; only the sketch tree
      // has content. Rows are plain divs, not ARIA treeitems, so read the rows
      // the tree widget itself marks.
      const containers = Array.from(document.querySelectorAll('.theia-TreeContainer'));
      const tree = containers
        .filter((candidate) => candidate.querySelectorAll('.theia-TreeNode').length > 0)
        .pop();
      if (!tree) return { found: false, rows };
      const nodes = Array.from(tree.querySelectorAll('.theia-TreeNode'));
      for (const node of nodes) {
        const level = Number(node.getAttribute('aria-level') ?? node.style.paddingLeft ?? 1);
        const raw = node.getAttribute('aria-label') ?? node.innerText ?? '';
        const label = raw.replace(/\\s+/g, ' ').trim();
        if (label) rows.push({ depth: Number.isFinite(level) && level > 0 ? level - 1 : 0, name: label });
      }
      return { found: rows.length > 0, rows };
    `);

    return {
      ...project,
      treeFound: listing?.found ?? false,
      entries: listing?.rows ?? [],
    };
  }

  /**
   * The text currently selected by the user in the editor.
   *
   * Looks at visible editors first: the IDE keeps many hidden editors (debug
   * inputs, previews, other tabs), and the first one in the list is almost
   * never the one on screen.
   */
  async getSelection() {
    return this.evaluate(`
      const editors = monacoApi.editor.getEditors();
      const visible = editors.filter((editor) => {
        const node = editor.getDomNode?.();
        return node && node.offsetParent !== null && node.getClientRects().length > 0;
      });
      const focused = visible.find((editor) => editor.hasTextFocus?.());
      const candidates = focused ? [focused, ...visible] : visible;

      for (const editor of candidates) {
        const model = editor.getModel();
        const selection = editor.getSelection();
        if (!model || !selection) continue;
        if (selection.isEmpty()) continue;
        return {
          path: model.uri.scheme === 'file' ? model.uri.path : null,
          uri: model.uri.toString(),
          language: model.getLanguageId(),
          text: model.getValueInRange(selection),
          selection: {
            startLine: selection.startLineNumber,
            startColumn: selection.startColumn,
            endLine: selection.endLineNumber,
            endColumn: selection.endColumn,
          },
          lineCount: model.getLineCount(),
        };
      }

      // Nothing selected: report the focused editor's caret so callers can
      // explain what is missing instead of guessing.
      const editor = candidates[0];
      const model = editor?.getModel();
      const position = editor?.getPosition();
      return {
        empty: true,
        path: model?.uri?.scheme === 'file' ? model.uri.path : null,
        caret: position ? { line: position.lineNumber, column: position.column } : null,
        visibleEditors: visible.length,
      };
    `);
  }

  /** Replace the current selection with new text and save the file. */
  async replaceSelection(text, { save = true } = {}) {
    const payload = JSON.stringify(text ?? '');
    return this.evaluate(`
      const editors = monacoApi.editor.getEditors();
      const visible = editors.filter((editor) => {
        const node = editor.getDomNode?.();
        return node && node.offsetParent !== null && node.getClientRects().length > 0;
      });
      const focused = visible.find((editor) => editor.hasTextFocus?.());
      const candidates = focused ? [focused, ...visible] : visible;
      const editor = candidates.find((item) => {
        const selection = item.getSelection?.();
        return selection && !selection.isEmpty();
      });
      if (!editor) throw new Error('Nothing is selected in the Arduino IDE editor.');

      const model = editor.getModel();
      const selection = editor.getSelection();
      const previous = model.getValueInRange(selection);
      editor.executeEdits('arduino-ide-mcp', [
        { range: selection, text: ${payload}, forceMoveMarkers: true },
      ]);
      editor.pushUndoStop?.();

      let saved = false;
      if (${save}) {
        await commands.executeCommand('core.save', { resource: model.uri });
        saved = true;
      }
      return {
        path: model.uri.scheme === 'file' ? model.uri.path : null,
        replacedText: previous,
        insertedText: ${payload},
        saved,
      };
    `);
  }

  /**
   * Replace the whole content of a file.
   *
   * Reads the file into an editor model first so that the IDE owns the buffer,
   * then saves through the IDE's own save command.
   */
  async writeFile(absolutePath, content, { save = true } = {}) {
    const path = normalisePath(absolutePath);
    const payload = JSON.stringify(content ?? '');
    await this.openFile(path);
    return this.evaluate(`
      const uri = monacoApi.Uri.file(${JSON.stringify(path)});
      const model = monacoApi.editor.getModel(uri);
      if (!model) throw new Error('File is not open in the IDE: ' + ${JSON.stringify(path)});
      const previousLength = model.getValueLength();
      model.setValue(${payload});
      let saved = false;
      if (${save}) {
        await commands.executeCommand('core.save', { resource: model.uri });
        saved = true;
      }
      return {
        path: ${JSON.stringify(path)},
        previousLength,
        newLength: model.getValueLength(),
        lineCount: model.getLineCount(),
        language: model.getLanguageId(),
        saved,
      };
    `);
  }

  /**
   * Apply a targeted edit to a range or a search string.
   *
   * Exactly one of `find` or `range` must be given. Using `find` is safer than
   * a raw selection because the caller sees the matched text before replacing.
   */
  async editRange(absolutePath, { find, range, text, occurrence = 1, save = true }) {
    const path = normalisePath(absolutePath);
    const payload = JSON.stringify(text ?? '');
    await this.openFile(path);
    return this.evaluate(`
      const uri = monacoApi.Uri.file(${JSON.stringify(path)});
      const model = monacoApi.editor.getModel(uri);
      if (!model) throw new Error('File is not open in the IDE: ' + ${JSON.stringify(path)});

      let target = null;
      if (${JSON.stringify(find ?? null)} !== null) {
        const matches = model.findMatches(
          ${JSON.stringify(find ?? '')},
          false,
          false,
          false,
          null,
          false
        );
        const index = ${Number(occurrence) || 1} - 1;
        if (!matches[index]) {
          throw new Error(
            'Text not found in ' + ${JSON.stringify(path)} + ': ' + ${JSON.stringify(find ?? '')}
          );
        }
        target = matches[index].range;
      } else if (${JSON.stringify(range ?? null)} !== null) {
        const r = ${JSON.stringify(range ?? null)};
        target = new monacoApi.Range(r.startLine, r.startColumn, r.endLine, r.endColumn);
      } else {
        throw new Error('Either find or range is required.');
      }

      const previous = model.getValueInRange(target);
      const editor = monacoApi.editor.getEditors()
        .find((item) => item.getModel()?.uri.toString() === uri.toString());
      if (editor) {
        editor.executeEdits('arduino-ide-mcp', [
          { range: target, text: ${payload}, forceMoveMarkers: true },
        ]);
        editor.pushUndoStop?.();
      } else {
        model.pushEditOperations([], [{ range: target, text: ${payload} }], () => null);
      }

      let saved = false;
      if (${save}) {
        await commands.executeCommand('core.save', { resource: model.uri });
        saved = true;
      }
      return {
        path: ${JSON.stringify(path)},
        previousText: previous,
        insertedText: ${payload},
        saved,
      };
    `);
  }

  /**
   * Create a file through the IDE's own "New file" dialog.
   *
   * Behaviour of that dialog (established against Arduino IDE 2.3.11):
   *  * it is rooted at the directory of the *active editor*, not at the project
   *    root, and the IDE remembers the last directory used during the session;
   *  * it accepts paths inside that directory, subdirectories included, but
   *    rejects absolute paths and `..` escapes;
   *  * because the base is remembered, passing "src/Widget.h" while the base is
   *    already `src` creates `src/src/Widget.h`.
   *
   * So the base is made deterministic first: an existing file whose directory
   * is the one we need is opened, then the dialog receives the path relative to
   * that base.
   */
  async createFile(relativePath, { content = '', overwriteCheck = true } = {}) {
    const project = await this.getProject();
    const relative = normalisePath(relativePath);
    if (!relative) throw new IdeError('A path for the new file is required.');
    if (relative.startsWith('/')) {
      throw new IdeError(
        `Pass a path relative to the project root (for example src/Widget.h), not an absolute path: ${relativePath}`
      );
    }
    const absolute = resolveInProject(project.root, relative);

    if (overwriteCheck) {
      const exists = await this.evaluate(`
        const uri = monacoApi.Uri.file(${JSON.stringify(absolute)});
        const model = monacoApi.editor.getModel(uri);
        if (model) return true;
        try {
          await commands.executeCommand('file-search.openFile', uri);
        } catch {
          return false;
        }
        return Boolean(monacoApi.editor.getModel(uri));
      `);
      if (exists) {
        throw new IdeError(
          `File already exists: ${absolute}. Use ide_write_file to change it, or pass overwrite: true.`
        );
      }
    }

    // Make the project root the dialog's base by opening a file that lives
    // there (the sketch .ino normally does). The dialog then accepts the whole
    // path relative to the root, subdirectories included.
    const anchor = await this.findAnchorFile(project.root);
    if (!anchor) {
      throw new IdeError(
        `Cannot anchor the New file dialog at ${project.root}: the IDE reports no file ` +
          'directly in the project root. Open the sketch .ino in the IDE and retry.'
      );
    }
    await this.openFile(anchor);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const targetDir = absolute.slice(0, absolute.lastIndexOf('/')) || project.root;
    // Path handed to the dialog: relative to the project root.
    const nameInBase = relative;

    // Step 1: dismiss leftovers, because a stale dialog steals the input.
    const dialogHelpers = `
      const isShown = (element) => {
        if (!element) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const isNewFileDialog = (overlay) =>
        /нов(ый|ого) файл|new file/i.test(
          (overlay.querySelector('.dialogTitle')?.textContent ?? '').trim()
        );
      const newFileDialogs = () =>
        Array.from(document.querySelectorAll('.dialogOverlay'))
          .filter(isShown)
          .filter(isNewFileDialog);
      const findOk = (overlay) =>
        Array.from(overlay.querySelectorAll('button'))
          .filter(isShown)
          .find((button) => /^(ОК|OK)$/i.test((button.textContent || '').trim()));
      const findInput = (overlay) =>
        Array.from(overlay.querySelectorAll('input.theia-input')).filter(isShown)[0];
    `;

    await this.evaluate(`
      ${dialogHelpers}
      for (const overlay of newFileDialogs()) {
        const cancel = Array.from(overlay.querySelectorAll('button'))
          .filter(isShown)
          .find((button) => /^(ОТМЕНИТЬ|CANCEL)$/i.test((button.textContent || '').trim()));
        if (cancel) cancel.click();
      }
      return true;
    `);
    await this.waitFor(`
      ${dialogHelpers}
      return newFileDialogs().length === 0;
    `, { timeoutMs: 5000, intervalMs: 120 });

    // Step 2: open a fresh dialog without awaiting the command, which only
    // settles once the dialog is closed.
    await this.connection.evaluateNoWait(
      expression(`
        ${dialogHelpers}
        commands.executeCommand('file.newFile').catch(() => {});
        return true;
      `)
    );

    const appeared = await this.waitFor(`
      ${dialogHelpers}
      return newFileDialogs().some((overlay) => Boolean(findInput(overlay)));
    `, { timeoutMs: 15000, intervalMs: 150 });
    if (!appeared) {
      throw new IdeError(
        'The New file dialog did not appear in the IDE. It may have been closed, ' +
          'or this IDE version changed its dialog.'
      );
    }

    // Step 3: type the name. Only the part below the base directory goes in.
    const typed = await this.evaluate(`
      ${dialogHelpers}
      const dialogs = newFileDialogs();
      const overlay = dialogs[dialogs.length - 1];
      const input = overlay ? findInput(overlay) : null;
      if (!input) return { ok: false, reason: 'no-input' };
      input.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(nameInBase)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: input.value };
    `);
    if (!typed?.ok) {
      throw new IdeError(`Could not fill in the New file dialog (${typed?.reason}).`);
    }

    // Step 4: confirm once the dialog accepts the name.
    const accepted = await this.waitFor(`
      ${dialogHelpers}
      return newFileDialogs().some((overlay) => {
        const ok = findOk(overlay);
        return Boolean(ok) && !ok.disabled;
      });
    `, { timeoutMs: 8000, intervalMs: 120 });

    if (!accepted) {
      // Cancel so a rejected name does not poison the next call.
      await this.evaluate(`
        ${dialogHelpers}
        for (const overlay of newFileDialogs()) {
          const cancel = Array.from(overlay.querySelectorAll('button'))
            .filter(isShown)
            .find((button) => /^(ОТМЕНИТЬ|CANCEL)$/i.test((button.textContent || '').trim()));
          if (cancel) cancel.click();
        }
        return true;
      `);
      throw new IdeError(
        `The IDE did not accept the file name "${nameInBase}". ` +
          'The New file dialog only accepts names inside the directory of the active ' +
          'editor; open a file in the target directory first.'
      );
    }

    const confirmed = await this.evaluate(`
      ${dialogHelpers}
      const dialogs = newFileDialogs();
      for (let index = dialogs.length - 1; index >= 0; index -= 1) {
        const ok = findOk(dialogs[index]);
        if (!ok || ok.disabled) continue;
        ok.click();
        return { ok: true };
      }
      return { ok: false };
    `);
    if (!confirmed?.ok) {
      throw new IdeError('Could not confirm the New file dialog.');
    }

    // Step 5: the dialog closes and the IDE opens the new file.
    await this.waitFor(`
      ${dialogHelpers}
      return newFileDialogs().length === 0;
    `, { timeoutMs: 8000, intervalMs: 150 });

    const opened = await this.waitFor(`
      const uri = monacoApi.Uri.file(${JSON.stringify(absolute)});
      return Boolean(monacoApi.editor.getModel(uri));
    `, { timeoutMs: 12000, intervalMs: 200 });
    if (!opened) {
      throw new IdeError(
        `The IDE did not open the newly created file: ${absolute}. ` +
          'Check the IDE window for an error dialog.'
      );
    }

    let written = null;
    if (content) {
      written = await this.writeFile(absolute, content, { save: true });
    } else {
      await this.evaluate(`
        const uri = monacoApi.Uri.file(${JSON.stringify(absolute)});
        await commands.executeCommand('core.save', { resource: uri });
        return true;
      `);
    }

    return {
      path: absolute,
      relativePath: relative,
      dialogBase: targetDir,
      dialogName: nameInBase,
      createdThrough: 'ide-dialog',
      lineCount: written?.lineCount ?? 0,
      language: written?.language ?? null,
      saved: true,
    };
  }

  /**
   * Find a file inside `directory` to open, which makes the IDE treat that
   * directory as the base for the New file dialog.
   *
   * Prefers a file directly in the directory; otherwise searches the project
   * tree for a nested file under it.
   */
  async findAnchorFile(directory) {
    const directoryNormalised = normalisePath(directory);
    return this.evaluate(`
      const wanted = ${JSON.stringify(directoryNormalised)};
      const models = monacoApi.editor.getModels()
        .map((model) => model.uri)
        .filter((uri) => uri.scheme === 'file')
        .map((uri) => uri.path)
        .filter((path) => !/keymaps\\.json$|Language Server|ICodeEditor/.test(path))
        .filter((path) => path.slice(0, path.lastIndexOf('/')) === wanted)
        .sort((a, b) => (b.endsWith('.ino') ? 1 : 0) - (a.endsWith('.ino') ? 1 : 0));
      return models.length > 0 ? models[0] : null;
    `);
  }

  /**
   * Poll a page predicate until it returns true or the timeout expires.
   *
   * `predicateBody` is the *body* of a function (not an arrow function): it
   * runs inside the page with the shared helpers available and must return a
   * truthy value when the awaited condition has happened.
   */
  async waitFor(predicateBody, { timeoutMs = 10000, intervalMs = 200 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(`
          try { return Boolean((function(){ ${predicateBody} })()); } catch { return false; }
        `);
        if (value) return true;
      } catch {
        /* retry while the page is busy */
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    return false;
  }

  /** Save all dirty editors. */
  async saveAll() {
    return this.evaluate(`
      await commands.executeCommand('core.save');
      return true;
    `);
  }

  /** Run the IDE's Verify (compile) command. */
  async verify() {
    return this.runBuildCommand('arduino-verify-sketch');
  }

  /** Run the IDE's Upload command. */
  async upload() {
    return this.runBuildCommand('arduino-upload-sketch');
  }

  /**
   * Trigger a build command and collect the output the IDE printed.
   *
   * The IDE writes progress into its Output panel; the panel is the only
   * reliable source, so we clear a marker, run the command and read the panel
   * until it stops changing.
   */
  async runBuildCommand(commandId) {
    const result = await this.evaluate(`
      // The Output panel is virtualised: its DOM holds only the lines currently
      // rendered, so innerText loses everything scrolled out of view. The full
      // transcript lives in the panel's Monaco model instead.
      const readOutput = () => {
        const model = monacoApi.editor
          .getModels()
          .find((candidate) => String(candidate.uri) === 'output:/Arduino');
        if (model) return model.getValue();
        const view = document.querySelector('#outputView');
        if (view) return view.innerText || '';
        return Array.from(document.querySelectorAll('.theia-output'))
          .map((panel) => panel.innerText || '')
          .join('\\n');
      };

      const before = readOutput();
      let settled = false;
      let startError = null;
      commands.executeCommand(${JSON.stringify(commandId)}).then(
        () => { settled = true; },
        (error) => { startError = String(error?.message ?? error); }
      );

      // The IDE prints progress while it works; stop once the text has been
      // unchanged for a while, or when the command itself settles.
      let previous = null;
      let stable = 0;
      let output = readOutput();
      for (let i = 0; i < 240; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        output = readOutput();
        if (startError) break;
        if (output === previous) {
          stable += 1;
          if (stable >= 6 && (settled || output !== before)) break;
        } else {
          stable = 0;
          previous = output;
        }
      }

      return {
        commandId: ${JSON.stringify(commandId)},
        settled,
        startError,
        output,
      };
    `, { timeoutMs: 180000 });

    const diagnostics = parseCompilerOutput(result.output);
    return {
      ...result,
      summary: summariseDiagnostics(diagnostics, { limit: 12 }),
      failure: classifyBuildFailure(result.output),
    };
  }

  /**
   * Read the build transcript the IDE already shows, without starting a build.
   *
   * Useful when the user has just compiled in the IDE: the diagnostics are
   * still there, and re-running the build would be slow and would discard what
   * they were looking at.
   *
   * This is the *last* build. Once a file changes, its diagnostics are stale,
   * so callers that need current errors must run `verify()` instead.
   */
  async readBuildOutput() {
    const output = await this.evaluate(`
      const model = monacoApi.editor
        .getModels()
        .find((candidate) => String(candidate.uri) === 'output:/Arduino');
      if (model) return model.getValue();
      const view = document.querySelector('#outputView');
      if (view) return view.innerText || '';
      return Array.from(document.querySelectorAll('.theia-output'))
        .map((panel) => panel.innerText || '')
        .join('\\n');
    `);
    const diagnostics = parseCompilerOutput(output);
    return {
      output,
      summary: summariseDiagnostics(diagnostics, { limit: 25 }),
      failure: classifyBuildFailure(output),
    };
  }
}
