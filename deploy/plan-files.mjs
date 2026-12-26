// What every plan is made with: the folder's files, and the Dockerfile that is
// written for it.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { findByName, isSettings } from './private-files.mjs';

const isFolder = (path) =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

const readText = (path) =>
  existsSync(path) ? readFileSync(path, 'utf8') : null;

// Its own `.dockerignore`: Docker reads `<Dockerfile>.dockerignore` in place of
// the folder's.
function writeDockerfile(dir, lines, ignored) {
  const folder = join(dir, 'build');
  mkdirSync(folder, { mode: 0o700 });
  const dockerfile = join(folder, 'Dockerfile');
  writeFileSync(dockerfile, `${lines.join('\n')}\n`);
  writeFileSync(`${dockerfile}.dockerignore`, `${ignored.join('\n')}\n`);
  return dockerfile;
}

// ========== An app without a Dockerfile ==========

// Not there while it's built either: the checkout's own token may be in `.git`,
// and the others are one computer's.
const NEVER_COPIED = [
  '**/.git',
  '**/node_modules',
  '**/.venv',
  '**/__pycache__',
  '**/.env.local',
  '**/.env.*.local',
];

// !SECURITY: who can pull the image reads what is in it. The build may need its
// settings (`.env.production` of Vite or Next.js), and may copy them too: they are
// deleted after it, before anything is taken over into the image.
// NOTE: what a package brings is its own, and public.
const REMOVE_SETTINGS =
  "find . -name node_modules -prune -o -name '.env*' -prune -exec rm -rf {} +";

// `node --env-file=.env server.js`, `uvicorn --env-file .env`: neither starts
// without the file.
const NEEDS_SETTINGS_PATTERN = /--env-file[=\s]+["']?(?:\S*\/)?\.env/v;

// A command that starts one of these programs: `NODE_ENV=production pnpm serve`.
const startsProgram = (command, names) =>
  new RegExp(
    `(?:^|[;&\\|])\\s*(?:\\w+=\\S*\\s+)*(?:(?:exec|corepack)\\s+)?(?<name>${names.join('|')})\\s`,
    'v',
  ).exec(command)?.groups.name;

// Of the system's (Debian): as little as they come with, and no list of all others.
const installing = (names) =>
  `apt-get update && apt-get install --yes --no-install-recommends ${names.join(' ')} && rm -rf /var/lib/apt/lists/*`;
const installSystemPackages = (names) =>
  names.length > 0 ? [`RUN ${installing(names)}`] : [];

// Two stages, both in /app: `steps` build it, on `from`, and `run` is what is left
// to run. `before`: an image that both are made of. `setup`: the build's own variables and
// tools. `dockerignore`: what the repository's own says. `warnings`: for the job's log.
function planApp(
  { context, buildArgs },
  dir,
  {
    before = [],
    from,
    setup = [],
    steps,
    run,
    dockerignore = readText(join(context, '.dockerignore')) ?? '',
    warnings = [],
  },
) {
  const names = buildArgs.map((arg) => arg.slice(0, arg.indexOf('=')));
  const dockerfile = writeDockerfile(
    dir,
    [
      ...before,
      `FROM ${from} AS build`,
      'WORKDIR /app',
      // Without a question to anybody.
      'ENV CI=true',
      ...setup,
      ...names.map((name) => `ARG ${name}`),
      'COPY . .',
      ...[...steps, REMOVE_SETTINGS].map((step) => `RUN ${step}`),
      '',
      ...run,
    ],
    // NOTE: last, so nothing in the repository's own brings these back.
    [dockerignore, ...NEVER_COPIED],
  );
  return {
    context,
    dockerfile,
    platforms: null,
    leftOut: findByName(context, isSettings, {
      skipped: ['.git', 'node_modules', '.venv'],
    }),
    warnings,
  };
}

export {
  NEEDS_SETTINGS_PATTERN,
  installSystemPackages,
  installing,
  isFolder,
  planApp,
  readText,
  startsProgram,
  writeDockerfile,
};
