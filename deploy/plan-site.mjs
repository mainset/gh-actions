// A static site that is built already: its files, and nothing to run.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { isFolder, writeDockerfile } from './plan-files.mjs';
import { findByName, isPrivate, listPaths } from './private-files.mjs';

// What a repository has, and a built site never.
const NOT_A_SITE = ['.git', 'node_modules', 'package.json'];
const EVERY_PLATFORM = ['linux/arm64', 'linux/amd64'];

function planSite(siteDir, dir) {
  if (!isFolder(siteDir)) {
    throw new ActionError(
      `site-dir isn't a folder: ${siteDir}. Build the site in a step before this one`,
    );
  }

  const entries = readdirSync(siteDir, {
    recursive: true,
    withFileTypes: true,
  });
  const pathOf = (entry) => join(entry.parentPath, entry.name);
  const project = NOT_A_SITE.find((name) => existsSync(join(siteDir, name)));
  if (project) {
    throw new ActionError(
      `site-dir has a ${project}, so it looks like a project and not like a built site, which anybody can read: ${siteDir}. Give the folder its build makes (dist, build, out)`,
    );
  }

  // !SECURITY: everything in the folder is online for anybody to read.
  const hidden = findByName(siteDir, isPrivate);
  if (hidden.length > 0) {
    throw new ActionError(
      `site-dir has files that anybody could read on your site, and nobody should: ${listPaths(hidden)}. Take them out of what your build copies there (often a folder public or static), or delete them in a step before this one`,
    );
  }

  // NOTE: files and folders only: what a link points at isn't in the image.
  const other = entries.find(
    (entry) => !entry.isFile() && !entry.isDirectory(),
  );
  if (other) {
    throw new ActionError(
      `site-dir has a link, and a site is files only: ${pathOf(other)}. Put a copy of the file there instead`,
    );
  }

  if (!entries.some((entry) => entry.isFile())) {
    throw new ActionError(
      `site-dir is empty: ${siteDir}. Does the step that builds the site write to this folder?`,
    );
  }

  return {
    context: siteDir,
    dockerfile: writeDockerfile(
      dir,
      ['FROM scratch', 'COPY . /site'],
      ['# Everything is the site’s.'],
    ),
    // Files are the same for any processor, and nothing is run to pack them.
    platforms: EVERY_PLATFORM,
    leftOut: [],
    warnings: [],
  };
}

export { planSite };
