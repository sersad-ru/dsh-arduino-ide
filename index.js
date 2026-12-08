#!/usr/bin/env node
/**
 * MCP server for a running Arduino IDE 2.x window.
 *
 * It connects to the IDE over the Chrome DevTools Protocol and exposes the
 * operations an agent needs to work inside the project the user has open:
 * reading and replacing the current selection, creating files through the
 * IDE's own dialog, editing and saving through the IDE's editor buffers, and
 * running the IDE's Verify/Upload commands.
 *
 * The IDE must be started with `--remote-debugging-port=9222`.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { IdeConnection, IdeError, IdeNotReachableError } from './lib/cdp.js';
import { IdeWorkbench, resolveInProject } from './lib/workbench.js';
import { buildUpdateReport } from './lib/updates.js';

const portArgument = process.argv
  .slice(2)
  .find((argument) => /^--port=\d+$/.test(argument));
const port = portArgument ? Number(portArgument.split('=')[1]) : 9222;

/**
 * The version this package was installed at.
 *
 * Read through the package's own manifest rather than duplicated as a literal,
 * so `ide_status` always names the version the plugin manager installed.
 */
const packageManifest = (() => {
  try {
    const manifest = fileURLToPath(new URL('./package.json', import.meta.url));
    return JSON.parse(readFileSync(manifest, 'utf8'));
  } catch {
    return {};
  }
})();
const packageVersion = packageManifest.version ?? 'unknown';

/**
 * The profile directory this package was installed into.
 *
 * DSH scrubs every `DSH_*` variable from the environment it hands to MCP
 * servers (see `scrubbedParentEnv` in `@deepseek-ai/dsh-subprocess`), so
 * `DSH_PROFILE_DIR` is not available here even though the agent's own shell
 * sees it. The profile is found by walking up from this package until a
 * `package.json` declares `dsh.profile`; that file also records the dependency
 * spec this package was installed with.
 */
function findProfileDir() {
  const starts = [fileURLToPath(new URL('.', import.meta.url)), process.cwd()];
  for (const start of starts) {
    let directory = start;
    for (let depth = 0; depth < 8; depth += 1) {
      try {
        const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
        if (manifest?.dsh?.profile) return directory;
      } catch {
        /* no manifest here; keep walking */
      }
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return null;
}

/**
 * The spec this package was installed with.
 *
 * Reading the recorded value is authoritative: a `link:` path, a Git address,
 * or a registry range each imply a different update path. A host that sets
 * `DSH_ARDUINO_IDE_SPEC` explicitly overrides the lookup.
 */
function readInstallSpec() {
  if (process.env.DSH_ARDUINO_IDE_SPEC) return process.env.DSH_ARDUINO_IDE_SPEC;
  const name = packageManifest.name;
  if (!name) return null;
  const profileDir = process.env.DSH_PROFILE_DIR ?? findProfileDir();
  if (!profileDir) return null;
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    const recorded =
      manifest.dependencies?.[name] ??
      manifest.devDependencies?.[name] ??
      manifest.optionalDependencies?.[name];
    return typeof recorded === 'string' ? recorded : null;
  } catch {
    return null;
  }
}

const installSpec = readInstallSpec();

const connection = new IdeConnection({ port });
const workbench = new IdeWorkbench(connection);

const server = new McpServer({
  name: 'arduino-ide',
  // Read from the manifest so the reported version cannot drift from the package.
  version: packageVersion,
});

/** Wrap a handler so IDE failures become readable tool errors. */
const guard = (handler) => async (args) => {
  try {
    const value = await handler(args);
    return {
      content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    };
  } catch (error) {
    if (error instanceof IdeNotReachableError || error instanceof IdeError) {
      return {
        isError: true,
        content: [{ type: 'text', text: error.message }],
      };
    }
    return {
      isError: true,
      content: [{ type: 'text', text: `Unexpected failure: ${error?.message ?? String(error)}` }],
    };
  }
};

server.registerTool(
  'ide_status',
  {
    title: 'Check the Arduino IDE connection',
    description:
      'Report whether the Arduino IDE window is reachable and which project is open. ' +
      'Call this first when an IDE tool fails.',
    inputSchema: {},
  },
  guard(async () => {
    let ideVersion = null;
    try {
      ideVersion = await workbench.getIdeVersion();
    } catch {
      /* a UI change must not make the status check fail */
    }
    const project = await workbench.getProject();
    return {
      connected: true,
      plugin: { name: 'dsh-arduino-ide', version: packageVersion },
      ide: { version: ideVersion },
      port,
      projectRoot: project.root,
      sketchName: project.sketchName,
      openFiles: project.openFiles,
    };
  })
);

server.registerTool(
  'ide_update_check',
  {
    title: 'Check for a newer plugin release',
    description:
      'Report the installed plugin version and whether the repository publishes a newer one, ' +
      'and how to update given how this copy was installed: DSH can update a registry package ' +
      'in place, can update a Git install only to a commit you name, and cannot update a local ' +
      'directory at all. Use it when the user asks whether a fix or IDE compatibility update ' +
      'exists. Pass checkRemote: false to skip the network lookup.',
    inputSchema: {
      checkRemote: z
        .boolean()
        .optional()
        .describe('Ask the repository for its published version (default true).'),
    },
  },
  guard(async ({ checkRemote }) =>
    buildUpdateReport({
      name: packageManifest.name ?? 'dsh-arduino-ide',
      version: packageVersion,
      repository: packageManifest.repository?.url ?? packageManifest.repository ?? '',
      spec: installSpec,
      lookup: checkRemote !== false,
    })
  )
);

server.registerTool(
  'ide_open_project',
  {
    title: 'Show the open Arduino project',
    description:
      'Return the project root, sketch name and the files currently open in the IDE ' +
      'plus the project tree as the explorer shows it.',
    inputSchema: {},
  },
  guard(async () => workbench.listFiles())
);

server.registerTool(
  'ide_get_selection',
  {
    title: 'Read the selection in the IDE editor',
    description:
      'Return the text the user has selected in the visible Arduino IDE editor, ' +
      'together with its file path and line/column range. ' +
      'If nothing is selected, reports the caret position instead.',
    inputSchema: {},
  },
  guard(async () => workbench.getSelection())
);

server.registerTool(
  'ide_replace_selection',
  {
    title: 'Replace the selection in the IDE editor',
    description:
      'Replace the text currently selected by the user with new text and save the file ' +
      'through the IDE. Nothing is replaced when no text is selected.',
    inputSchema: {
      text: z.string().describe('The replacement text.'),
      save: z.boolean().optional().describe('Save the file after editing (default true).'),
    },
  },
  guard(async ({ text, save }) => workbench.replaceSelection(text, { save: save !== false }))
);

server.registerTool(
  'ide_read_file',
  {
    title: 'Read a project file',
    description:
      'Read a file of the open project through its editor in the IDE. ' +
      'The path is relative to the project root, for example src/Widget.h.',
    inputSchema: {
      path: z.string().describe('File path relative to the open project root.'),
    },
  },
  guard(async ({ path }) => {
    const project = await workbench.getProject();
    const absolute = resolveInProject(project.root, path);
    return workbench.readFile(absolute);
  })
);

server.registerTool(
  'ide_write_file',
  {
    title: 'Write a project file',
    description:
      'Replace the whole content of an existing project file, using the IDE editor buffer ' +
      'and the IDE save command. Create the file first with ide_create_file.',
    inputSchema: {
      path: z.string().describe('File path relative to the open project root.'),
      content: z.string().describe('The complete new file content.'),
      save: z.boolean().optional().describe('Save after writing (default true).'),
    },
  },
  guard(async ({ path, content, save }) => {
    const project = await workbench.getProject();
    const absolute = resolveInProject(project.root, path);
    return workbench.writeFile(absolute, content, { save: save !== false });
  })
);

server.registerTool(
  'ide_edit',
  {
    title: 'Edit part of a project file',
    description:
      'Replace one occurrence of a text fragment, or an explicit line/column range, inside ' +
      'a project file and save it. Prefer this over ide_write_file when changing a small part. ' +
      'Provide either find or range, not both.',
    inputSchema: {
      path: z.string().describe('File path relative to the open project root.'),
      find: z.string().optional().describe('Exact text to replace; the first match by default.'),
      occurrence: z.number().int().min(1).optional().describe('Which match to replace (default 1).'),
      range: z
        .object({
          startLine: z.number().int().min(1),
          startColumn: z.number().int().min(1),
          endLine: z.number().int().min(1),
          endColumn: z.number().int().min(1),
        })
        .optional()
        .describe('Explicit 1-based range, when find is not used.'),
      text: z.string().describe('The replacement text.'),
      save: z.boolean().optional().describe('Save after editing (default true).'),
    },
  },
  guard(async ({ path, find, range, text, occurrence, save }) => {
    const project = await workbench.getProject();
    const absolute = resolveInProject(project.root, path);
    return workbench.editRange(absolute, {
      find: find ?? null,
      range: range ?? null,
      text,
      occurrence: occurrence ?? 1,
      save: save !== false,
    });
  })
);

server.registerTool(
  'ide_create_file',
  {
    title: 'Create a project file through the IDE dialog',
    description:
      'Create a new file using the IDE\'s own "New file" dialog, so it is registered in the ' +
      'project exactly like a manual creation. The path may include directories, for example ' +
      'src/Widget.h, and the file is created in that subdirectory. ' +
      'Content is written afterwards through the editor and saved.',
    inputSchema: {
      path: z
        .string()
        .describe('New file path relative to the project root, e.g. src/Widget.h.'),
      content: z.string().optional().describe('Initial file content (default empty).'),
      overwrite: z
        .boolean()
        .optional()
        .describe('Allow replacing an existing file with this name (default false).'),
    },
  },
  guard(async ({ path, content, overwrite }) =>
    workbench.createFile(path, { content: content ?? '', overwriteCheck: !overwrite })
  )
);

server.registerTool(
  'ide_open_file',
  {
    title: 'Open a file in the IDE',
    description: 'Open a project file in an Arduino IDE editor tab.',
    inputSchema: {
      path: z.string().describe('File path relative to the open project root.'),
    },
  },
  guard(async ({ path }) => {
    const project = await workbench.getProject();
    const absolute = resolveInProject(project.root, path);
    return workbench.openFile(absolute);
  })
);

server.registerTool(
  'ide_save_all',
  {
    title: 'Save all editors',
    description: 'Ask the IDE to save every modified editor.',
    inputSchema: {},
  },
  guard(async () => {
    await workbench.saveAll();
    return { saved: true };
  })
);

server.registerTool(
  'ide_verify',
  {
    title: 'Compile the sketch in the IDE',
    description:
      'Run the IDE\'s Verify (compile) command and return the compiler diagnostics it produced, ' +
      'already parsed into file, line, column, severity and message, plus the raw transcript. ' +
      'The board and port are whatever the user has selected in the IDE. ' +
      'When the user has already compiled, prefer ide_problems to read the result without rebuilding.',
    inputSchema: {},
  },
  guard(async () => workbench.verify())
);

server.registerTool(
  'ide_problems',
  {
    title: 'Read the IDE build output and its errors',
    description:
      'Read what the Arduino IDE\'s Output panel currently shows and parse it into diagnostics. ' +
      'Use it right after the user compiled in the IDE themselves, to explain their errors ' +
      'without triggering another build. It returns the LAST build, not a fresh one: if any file ' +
      'changed since that build, call ide_verify instead. Arduino IDE 2.x does not publish ' +
      'compiler errors as editor markers, so this transcript is the only source.',
    inputSchema: {
      includeRaw: z
        .boolean()
        .optional()
        .describe('Also return the raw transcript text (default false; it is long).'),
    },
  },
  guard(async ({ includeRaw }) => {
    const result = await workbench.readBuildOutput();
    if (includeRaw) return result;
    const { output, ...rest } = result;
    return rest;
  })
);

server.registerTool(
  'ide_upload',
  {
    title: 'Upload the sketch from the IDE',
    description:
      'Run the IDE\'s Upload command and return the output it printed. ' +
      'Only do this when the user asks to flash the board.',
    inputSchema: {},
  },
  guard(async () => workbench.upload())
);

const transport = new StdioServerTransport();
await server.connect(transport);

const shutdown = async () => {
  await connection.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
