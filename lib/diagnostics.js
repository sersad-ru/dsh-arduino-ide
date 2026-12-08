/**
 * Turn the Arduino IDE's build transcript into structured diagnostics.
 *
 * Arduino IDE 2.x does not publish compiler errors as editor markers: the
 * Problems view stays empty and Monaco has no markers, so an agent can only
 * read the text the build printed. The raw text is unpleasant to work with —
 * it repeats itself, wraps long lines at the panel width, and interleaves the
 * caret art gcc prints under each message — so this module extracts the facts
 * that matter: which file, which line and column, how serious, and what the
 * compiler actually said.
 *
 * The transcript is read after the wrap, so a diagnostic header may be broken
 * across two lines ("...: error" + ": text"). Both forms are handled.
 */

/** gcc/clang diagnostic header: `path:line:col: severity: message`. */
const HEADER = /^(.+?):(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.*)$/;

/** A `path:line: severity: message` header, as some tools print (no column). */
const HEADER_NO_COLUMN = /^(.+?):(\d+):\s*(fatal error|error|warning|note):\s*(.*)$/;

/** Lines the compiler prints as source context under a diagnostic. */
const CONTEXT = /^\s*\d+\s*\|\s?(.*)$/;

/** The caret line under the offending fragment. */
const CARET = /^\s*\|?\s*[~^]+\s*$/;

/** Continuation of a wrapped header: a bare `: message` or `: error: text`. */
const WRAPPED_HEADER = /^:\s*(?:(fatal error|error|warning|note):\s*)?(.*)$/;

const SEVERITY_RANK = { 'fatal error': 0, error: 1, warning: 2, note: 3 };

/**
 * Join the wrapped lines of *diagnostic messages* back together.
 *
 * The Output panel wraps at its width, so one compiler message can arrive as
 * several lines. Only lines that belong to a diagnostic header are joined: a
 * line starting with `:` continues the previous one, and so does a line that
 * follows a header ending in an open bracket or a bare `severity:`.
 *
 * Everything else is left alone. Build transcripts contain long shell commands
 * and file lists that also end in brackets; joining those would merge the whole
 * transcript into one line and hide every diagnostic in it.
 */
function unwrapLines(text) {
  const raw = text.split('\n');
  const lines = [];

  for (const line of raw) {
    const trimmedEnd = line.replace(/\s+$/, '');
    const previous = lines.length > 0 ? lines[lines.length - 1] : null;

    if (previous !== null) {
      const previousIsHeader =
        HEADER.test(previous) || HEADER_NO_COLUMN.test(previous);
      const previousIsContinuation =
        /^:\s/.test(previous) ||
        (/^(?:fatal error|error|warning|note):/.test(previous) && previous.length < 12);

      const continuation =
        /^:\s/.test(trimmedEnd) ||
        ((previousIsHeader || previousIsContinuation) &&
          (/[([{]$/.test(previous) || /(?:fatal error|error|warning|note):$/.test(previous)) &&
          !CONTEXT.test(trimmedEnd) &&
          !CARET.test(trimmedEnd) &&
          !(HEADER.test(trimmedEnd) || HEADER_NO_COLUMN.test(trimmedEnd)));

      if (continuation) {
        lines[lines.length - 1] = previous + trimmedEnd.trimStart();
        continue;
      }
    }
    lines.push(trimmedEnd);
  }
  return lines;
}

/**
 * Extract diagnostics from a build transcript.
 *
 * Returns objects shaped as
 *   { file, line, column, severity, message, code, context }
 * where `context` holds the source line the compiler echoed, when present, and
 * `code` the `[-Wunused-variable]` style flag.
 */
export function parseCompilerOutput(text) {
  if (typeof text !== 'string' || text.trim() === '') return [];

  const lines = unwrapLines(text);
  const diagnostics = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    let match = HEADER.exec(line);
    let file;
    let lineNumber;
    let column;
    let severity;
    let message;

    if (match) {
      [, file, lineNumber, column, severity, message] = match;
    } else {
      match = HEADER_NO_COLUMN.exec(line);
      if (!match) continue;
      [, file, lineNumber, severity, message] = match;
      column = null;
    }

    // A header wrapped mid-message continues on the following lines, which the
    // panel may also split mid-word. Continuation stops at the source context,
    // at the next header, or at a line that is not part of the message.
    let lookahead = index + 1;
    while (lookahead < lines.length) {
      const next = lines[lookahead];
      if (CONTEXT.test(next) || CARET.test(next)) break;
      if (HEADER.test(next) || HEADER_NO_COLUMN.test(next)) break;

      const wrapped = WRAPPED_HEADER.exec(next);
      if (wrapped) {
        // `: severity: text` restates the severity; `: text` continues it.
        if (wrapped[1]) severity = wrapped[1];
        message = `${message}${wrapped[2]}`;
        index = lookahead;
        lookahead += 1;
        continue;
      }

      // A plain fragment with no header of its own is the tail of the message
      // when the panel broke it mid-word or mid-bracket.
      if (/^\s*$/.test(next)) break;
      if (/^(exit status|Compilation error|Использована платформа|Ошибка)/i.test(next)) break;
      if (!/^\s/.test(next) || /[([{]$/.test(message)) {
        message = `${message}${next}`;
        index = lookahead;
        lookahead += 1;
        continue;
      }
      break;
    }

    // Skip in-file source context that belongs to this diagnostic.
    let context = null;
    let cursor = index + 1;
    while (cursor < lines.length && cursor <= index + 12) {
      const candidate = lines[cursor];
      if (HEADER.test(candidate) || HEADER_NO_COLUMN.test(candidate)) break;
      const contextMatch = CONTEXT.exec(candidate);
      if (contextMatch && context === null) {
        context = contextMatch[1];
      } else if (CARET.test(candidate)) {
        // Caret art marks the end of this diagnostic's context block.
        cursor += 1;
        break;
      } else if (candidate.trim() === '') {
        break;
      }
      cursor += 1;
    }
    index = Math.max(index, cursor - 1);

    const codeMatch = /\[(-W[^\]]+|-[a-z-]+)\]\s*$/.exec(message.trim());
    diagnostics.push({
      file,
      line: Number(lineNumber),
      column: column === null ? null : Number(column),
      severity,
      message: message.trim(),
      code: codeMatch ? codeMatch[1] : null,
      context,
    });
  }

  return diagnostics;
}

/** Summarise diagnostics: counts plus the first few of each severity. */
export function summariseDiagnostics(diagnostics, { limit = 10 } = {}) {
  const bySeverity = { 'fatal error': 0, error: 0, warning: 0, note: 0 };
  for (const diagnostic of diagnostics) {
    if (bySeverity[diagnostic.severity] === undefined) {
      bySeverity[diagnostic.severity] = 0;
    }
    bySeverity[diagnostic.severity] += 1;
  }

  const ranked = [...diagnostics].sort((a, b) => {
    const left = SEVERITY_RANK[a.severity] ?? 9;
    const right = SEVERITY_RANK[b.severity] ?? 9;
    if (left !== right) return left - right;
    if (a.file !== b.file) return String(a.file).localeCompare(String(b.file));
    return a.line - b.line;
  });

  const files = [...new Set(diagnostics.map((item) => item.file))];
  const failed =
    bySeverity['fatal error'] > 0 || bySeverity.error > 0;

  return {
    success: !failed,
    counts: bySeverity,
    files,
    items: ranked.slice(0, limit),
    truncated: Math.max(0, ranked.length - limit),
  };
}

/**
 * Recognise build failures that are not diagnostics, so the model can explain
 * them instead of searching the transcript for a path that is not there.
 */
export function classifyBuildFailure(text) {
  if (typeof text !== 'string') return null;
  if (/Отсутствует FQBN|missing FQBN/i.test(text)) {
    return {
      kind: 'no-board-selected',
      hint:
        'No board is selected in the Arduino IDE, so the build never started. ' +
        'Ask the user to pick a board in the IDE toolbar (Tools ▸ Board).',
    };
  }
  if (/No such file or directory/.test(text)) {
    return {
      kind: 'missing-file',
      hint: 'A file the sketch includes does not exist at that path.',
    };
  }
  if (/Permission denied|Access is denied/i.test(text)) {
    return { kind: 'permission', hint: 'A file the build needs could not be read or written.' };
  }
  if (/region .* overflowed|Sketch too big/i.test(text)) {
    return {
      kind: 'size-overflow',
      hint: 'The compiled sketch does not fit the board flash or RAM.',
    };
  }
  if (/exit status \d+/.test(text) && !/:\d+:\d+: (error|fatal error)/.test(text)) {
    return {
      kind: 'build-tool-failure',
      hint:
        'The build tool exited with an error that is not a compiler diagnostic; ' +
        'read the transcript for the tool message.',
    };
  }
  return null;
}
