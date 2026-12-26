// Files that nobody else should read, wherever they lie in a folder: settings
// (`.env`, `.env.production`, `.envrc`: a password sooner or later), and `.git`,
// where a checkout keeps the job's own token.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const SETTINGS = '.env';
const SHOWN = 10;

const isSettings = (name) => name.startsWith(SETTINGS);
const isPrivate = (name) => name === '.git' || isSettings(name);

// The paths, from `root`, of what `isWanted` says of its name. Nothing is looked
// for inside of it, nor in a folder of `skipped`.
function findByName(root, isWanted, { skipped = [], folder = '' } = {}) {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap(
    (entry) => {
      const path = join(folder, entry.name);
      if (isWanted(entry.name)) {
        return [path];
      }

      return entry.isDirectory() && !skipped.includes(entry.name)
        ? findByName(root, isWanted, { skipped, folder: path })
        : [];
    },
  );
}

// For the job's log: a few of them, and how many more.
// NOTE: a name can have a line break, and a line can be a command to the runner.
function listPaths(paths) {
  const shown = paths
    .slice(0, SHOWN)
    .map((path) => path.replaceAll(/\p{Cc}/gv, '?'))
    .join(', ');
  const more = paths.length - SHOWN;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

export { findByName, isPrivate, isSettings, listPaths };
