/**
 * Report the plugin version and whether a newer one exists upstream.
 *
 * Why this exists: a plugin that drives another application's UI breaks when
 * that application changes, and this one also carries fixes for its own bugs.
 * The user needs to learn about a new release without watching the repository,
 * and needs to know which way to update, because DSH has two different update
 * paths and this plugin's own install form decides which one applies:
 *
 *  - installed as a registry package (`name@version`), DSH itself lists newer
 *    versions and updates in place;
 *  - installed from Git *pinned to a full commit*, DSH can update too, but only
 *    to a commit the caller names;
 *  - installed from a Git address without a commit, or from a local directory,
 *    DSH offers no update at all.
 *
 * So the report says what the current install can do, and what to do instead.
 */

/** Milliseconds before a remote version lookup is abandoned. */
const LOOKUP_TIMEOUT_MS = 6000;

/** Compare two dotted numeric versions; returns true when `a` is newer than `b`. */
export function isNewer(a, b) {
  const parse = (value) =>
    String(value ?? '')
      .replace(/^v/, '')
      .split('-')[0]
      .split('.')
      .map((part) => Number.parseInt(part, 10))
      .map((part) => (Number.isFinite(part) ? part : 0));

  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const one = left[index] ?? 0;
    const other = right[index] ?? 0;
    if (one !== other) return one > other;
  }
  return false;
}

/**
 * Classify a recorded dependency spec into the update path DSH supports.
 *
 * The forms mirror what the plugin manager accepts: a full 40-character commit
 * is required for a Git update, and a registry range or exact version for a
 * registry update.
 */
export function classifyInstallSpec(spec) {
  if (typeof spec !== 'string' || spec.trim() === '') {
    return { kind: 'unknown', updatable: false, hint: 'No recorded install spec.' };
  }
  const value = spec.trim();

  if (/^(file|link):/i.test(value)) {
    return {
      kind: 'local',
      updatable: false,
      hint:
        'Installed from a local directory, so DSH cannot update it. Replace the ' +
        'directory with the new checkout, or reinstall from the repository.',
    };
  }

  const isGit = /^(git\+|github:|gitlab:|bitbucket:|gist:|https?:\/\/|ssh:\/\/|git@)/i.test(value);
  if (isGit) {
    // `#<40 hex>` with at most one `path:` parameter is what the manager accepts.
    const hashIndex = value.indexOf('#');
    const fragment = hashIndex === -1 ? '' : value.slice(hashIndex + 1);
    const parts = fragment.split('&');
    const paths = parts.filter((part) => part.startsWith('path:'));
    const commits = parts.filter((part) => !part.startsWith('path:'));
    const pinned = paths.length <= 1 && commits.length === 1 && /^[0-9a-f]{40}$/i.test(commits[0]);

    if (pinned) {
      return {
        kind: 'git-commit',
        updatable: true,
        hint:
          'Installed from a Git commit. DSH updates it to a commit you name: ' +
          'paste the new full commit hash in Plugins ▸ Update.',
      };
    }
    // A bare branch, tag or range: pnpm records it, but the manager refuses an update.
    const reference = fragment === '' ? 'no reference' : fragment;
    return {
      kind: 'git-ref',
      updatable: false,
      hint:
        'Installed from a Git address without a pinned commit (' +
        reference +
        '), which DSH cannot update. Reinstall from the new commit, or install a ' +
        'commit-pinned address so later updates work.',
    };
  }

  return {
    kind: 'registry',
    updatable: true,
    hint: 'Installed from a package registry; DSH lists newer versions and updates in place.',
  };
}

/**
 * Ask the repository for its published version.
 *
 * Reads the manifest on the default branch. Any failure (offline, private
 * repository, rate limit, unexpected shape) is reported as `unavailable` with
 * the reason, never as a stack trace, because this runs while the user is
 * working and must not disrupt the session.
 */
async function fetchLatestVersion({ repository, branch = 'HEAD' }) {
  const match = /github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?(?:$|[/#?])/.exec(repository ?? '');
  if (!match) {
    return { available: false, reason: 'No GitHub repository is declared in package.json.' };
  }
  const [, owner, name] = match;
  const url = `https://raw.githubusercontent.com/${owner}/${name}/${branch}/package.json`;

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
      headers: { 'user-agent': 'dsh-arduino-ide' },
    });
    if (!response.ok) {
      return {
        available: false,
        reason: `The repository answered HTTP ${response.status} for ${owner}/${name}.`,
        url,
      };
    }
    const manifest = await response.json();
    if (typeof manifest?.version !== 'string') {
      return { available: false, reason: 'The published manifest declares no version.', url };
    }
    return { available: true, version: manifest.version, url, repository: `${owner}/${name}` };
  } catch (error) {
    return {
      available: false,
      reason: `Could not reach the repository: ${error?.message ?? String(error)}`,
      url,
    };
  }
}

/**
 * Build the update report.
 *
 * `lookup` is injected so the caller decides whether to touch the network; the
 * tool exposes that as a parameter because a user offline or behind a proxy
 * should still get the install-form verdict without waiting for a timeout.
 */
export async function buildUpdateReport({
  name,
  version,
  repository,
  spec,
  lookup = true,
}) {
  const install = classifyInstallSpec(spec);
  const report = {
    plugin: { name, version },
    installedFrom: spec ?? null,
    installKind: install.kind,
    updatableByDsh: install.updatable,
    howToUpdate: install.hint,
  };

  if (!lookup) {
    return report;
  }

  const latest = await fetchLatestVersion({ repository });
  report.latest = latest;

  if (!latest.available) {
    report.status = 'unknown';
    return report;
  }

  if (isNewer(latest.version, version)) {
    report.status = 'update-available';
    report.nextStep = updateInstruction(install, latest.version);
  } else {
    report.status = 'current';
    report.note = 'The published version is not newer than the installed one.';
  }
  return report;
}

/** The concrete next step for this install form. */
function updateInstruction(install, latestVersion) {
  switch (install.kind) {
    case 'registry':
      return (
        `Open Plugins in DSH; version ${latestVersion} is offered as an update. ` +
        'DSH installs it in place.'
      );
    case 'git-commit':
      return (
        `Open Plugins ▸ Update and give the commit of version ${latestVersion}. ` +
        'DSH requires a full 40-character commit hash, not a branch name.'
      );
    default:
      return (
        `Reinstall the plugin from version ${latestVersion} ` +
        '(Plugins ▸ Add plugin with the repository address), because this install ' +
        'form cannot be updated in place.'
      );
  }
}
