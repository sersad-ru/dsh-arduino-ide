/**
 * Skill provider for the arduino-ide bundle.
 *
 * Registers every `skills/<name>/SKILL.md` in this package as a DSH skill, so
 * installing the bundle delivers both the MCP tools and the written guidance
 * an agent needs to use them. Without this, the skill would have to be copied
 * into `~/.dsh/skills` by hand on every machine.
 *
 * The frontmatter parser is deliberately small: it reads the top-level scalars
 * this package's own skill files use. It also tolerates a `description`
 * containing `: `, which a strict YAML parser would reject.
 */

import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** `<package>/lib/skills.js` -> `<package>/` */
const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SKILLS_DIR = join(PACKAGE_ROOT, 'skills');

const PROVIDER = 'arduino-ide';
const SOURCE = 'agent-plugin:arduino-ide';
const RANK = 600; // BUNDLED_SKILL_RANK from @deepseek-ai/dsh-skill
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Split `---\n...\n---` from the body; null when the file is not a skill. */
function splitFrontmatter(text) {
  if (!text.startsWith('---')) return null;
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  return { frontmatter: match[1], body: text.slice(match[0].length) };
}

/** Read one top-level scalar: plain, single- or double-quoted. */
function scalar(frontmatter, key) {
  const pattern = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm');
  const match = pattern.exec(frontmatter);
  if (!match) return undefined;
  let value = match[1].trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  }
  return value.length > 0 ? value : undefined;
}

/** Read one top-level boolean. */
function boolValue(frontmatter, key) {
  const raw = scalar(frontmatter, key);
  if (raw === undefined) return undefined;
  return /^(true|yes|on)$/i.test(raw);
}

function parseSkill(text) {
  const parts = splitFrontmatter(text);
  if (!parts) return undefined;
  const name = scalar(parts.frontmatter, 'name');
  const description = scalar(parts.frontmatter, 'description');
  if (!name || !description || !SKILL_NAME.test(name)) return undefined;

  const whenToUse = scalar(parts.frontmatter, 'whenToUse');
  const modelOff = boolValue(parts.frontmatter, 'disable-model-invocation');
  const userOff = boolValue(parts.frontmatter, 'user-invocable');

  return {
    name,
    description,
    ...(whenToUse ? { whenToUse } : {}),
    invocation: { modelInvocable: modelOff !== true, userInvocable: userOff !== false },
    body: parts.body,
  };
}

async function listSkills(ctx) {
  if (!existsSync(SKILLS_DIR)) {
    throw new Error(`arduino-ide: skills directory is missing: ${SKILLS_DIR}`);
  }

  let entries;
  try {
    entries = await readdir(SKILLS_DIR, { withFileTypes: true });
  } catch (error) {
    throw new Error(`arduino-ide: cannot read skills: ${error.message}`);
  }

  const found = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue;
    const file = join(SKILLS_DIR, entry.name, 'SKILL.md');
    if (!existsSync(file)) continue;
    try {
      const parsed = parseSkill(await readFile(file, 'utf8'));
      if (!parsed) {
        ctx.logger?.warn?.(`[${PROVIDER}] skill ${entry.name} skipped: invalid frontmatter`);
        continue;
      }
      found.push({
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
        invocation: parsed.invocation,
        provider: PROVIDER,
        source: SOURCE,
        resourceBase: { kind: 'directory', path: join(SKILLS_DIR, entry.name) },
        rank: RANK,
        locator: pathToFileURL(file),
        path: file,
        command: false,
      });
    } catch (error) {
      ctx.logger?.warn?.(`[${PROVIDER}] skill ${entry.name} skipped: ${error}`);
    }
  }
  return found;
}

const provider = {
  name: PROVIDER,

  async list() {
    return listSkills(provider.ctx ?? {});
  },

  async get(candidate) {
    const parsed = parseSkill(await readFile(candidate.path, 'utf8'));
    if (!parsed) throw new Error(`skill ${candidate.name} has invalid frontmatter`);
    return {
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
      invocation: parsed.invocation,
      provider: PROVIDER,
      source: SOURCE,
      resourceBase: candidate.resourceBase,
      content: parsed.body.replace(/^\n+/, ''),
    };
  },
};

/** Cordis plugin metadata. */
export const name = 'arduino-ide';
export const inject = ['skills'];

/** Register the package-backed skill provider on `ctx.skills`. */
export function apply(ctx) {
  provider.ctx = ctx;
  ctx.skills.registerProvider(() => provider);
}
