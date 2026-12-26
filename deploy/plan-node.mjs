// A Node.js or Bun app without a Dockerfile: package.json and its lockfile say how it's
// built, and its start script what runs it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import {
  NEEDS_SETTINGS_PATTERN,
  installing,
  planApp,
  readText,
  startsProgram,
} from './plan-files.mjs';

const DEFAULT_NODE_MAJOR = 26;
const DEFAULT_BUN_VERSION = '1';

function parsePackageJson(context, text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new ActionError(
      `package.json isn't JSON: ${context}. \`npm install\` there says where the mistake is`,
    );
  }
}

// Null: it has none, or no package.json that can be read.
function startScriptOf(context) {
  try {
    const { scripts } = JSON.parse(readText(join(context, 'package.json')));
    return typeof scripts?.start === 'string' ? scripts.start : null;
  } catch {
    return null;
  }
}

function readPackageJson(context) {
  const packageJson = parsePackageJson(
    context,
    readText(join(context, 'package.json')),
  );
  const start = packageJson?.scripts?.start;
  if (typeof start !== 'string') {
    throw new ActionError(
      'package.json has no start script, which is what runs the app. Add one ("start": "node server.js"), or a Dockerfile. For a static site, build it in a step before this one and give its folder as site-dir',
    );
  }

  if (NEEDS_SETTINGS_PATTERN.test(start)) {
    throw new ActionError(
      'The start script needs a .env file (--env-file), and none is ever in the image. Write --env-file-if-exists in its place, and set the app’s variables in the console',
    );
  }

  // Installed to build the app, and not in the image that runs it.
  // NOTE: Node.js's own images had Yarn before version 26.
  if (startsProgram(start, ['pnpm'])) {
    throw new ActionError(
      'The start script runs pnpm, which isn’t there when the app runs. Write npm run in its place ("start": "npm run serve"): it runs the same scripts. Or add a Dockerfile',
    );
  }

  return packageJson;
}

// `.nvmrc`, `.node-version`, or what package.json asks for: a major version.
function nodeMajorOf(context, { engines }) {
  const pinned = ['.nvmrc', '.node-version']
    .map((name) =>
      /^\s*v?(?<major>\d{2})\b/v.exec(readText(join(context, name)) ?? ''),
    )
    .find(Boolean);
  if (pinned) {
    return Number(pinned.groups.major);
  }

  const { groups } =
    /^\s*(?<atLeast>>=?)?\D*(?<major>\d{2})\b/v.exec(
      typeof engines?.node === 'string' ? engines.node : '',
    ) ?? {};
  if (!groups) {
    return DEFAULT_NODE_MAJOR;
  }

  const major = Number(groups.major);
  return groups.atLeast ? Math.max(major, DEFAULT_NODE_MAJOR) : major;
}

// The version in `"packageManager": "pnpm@10.1.0+sha512.…"`.
const packageManagerVersion = ({ packageManager }, name) =>
  new RegExp(`^${name}@(?<version>\\d+\\.\\d+\\.\\d+)(?:\\+|$)`, 'v').exec(
    typeof packageManager === 'string' ? packageManager : '',
  )?.groups.version;

// Of what runs a script that starts with `bun`, too.
const bunVersionOf = (context, packageJson) =>
  packageManagerVersion(packageJson, 'bun') ??
  /^\s*(?<version>\d+\.\d+\.\d+)\s*$/v.exec(
    readText(join(context, '.bun-version')) ?? '',
  )?.groups.version ??
  DEFAULT_BUN_VERSION;

// How each package manager installs exactly what its lockfile says, and leaves
// only what the app runs with.
const PACKAGE_MANAGERS = [
  {
    lockfiles: ['package-lock.json', 'npm-shrinkwrap.json'],
    stepsFor: () => ({
      install: ['npm ci'],
      build: 'npm run build',
      prune: 'npm prune --omit=dev',
    }),
  },
  {
    lockfiles: ['pnpm-lock.yaml'],
    stepsFor(packageJson) {
      const version = packageManagerVersion(packageJson, 'pnpm');
      if (!version) {
        throw new ActionError(
          'package.json doesn’t say which pnpm: add "packageManager": "pnpm@<version>", as `pnpm --version` prints it',
        );
      }

      return {
        install: [
          `npm install --global pnpm@${version}`,
          'pnpm install --frozen-lockfile',
        ],
        build: 'pnpm run build',
        prune: 'pnpm prune --prod',
      };
    },
  },
  {
    lockfiles: ['yarn.lock'],
    stepsFor(packageJson, { lockfile }) {
      if (!lockfile.includes('# yarn lockfile v1')) {
        throw new ActionError(
          'Only Yarn 1 works without a Dockerfile: add one for this version of Yarn',
        );
      }

      const version = packageManagerVersion(packageJson, 'yarn') ?? '1.22.22';
      return {
        install: [
          `npm install --global --force yarn@${version}`,
          'yarn install --frozen-lockfile',
        ],
        build: 'yarn run build',
        prune:
          'yarn install --frozen-lockfile --production --ignore-scripts --prefer-offline',
      };
    },
  },
  {
    lockfiles: ['bun.lock', 'bun.lockb'],
    stepsFor: (packageJson, { context }) => ({
      install: [
        `npm install --global bun@${bunVersionOf(context, packageJson)}`,
        'bun install --frozen-lockfile',
      ],
      build: 'bun run build',
      // NOTE: it adds what is missing, and takes nothing away.
      prune:
        'rm -rf node_modules && bun install --frozen-lockfile --production',
    }),
  },
];

const findPackageManager = (context) =>
  PACKAGE_MANAGERS.flatMap(({ lockfiles, stepsFor }) =>
    lockfiles
      .filter((name) => existsSync(join(context, name)))
      .map((name) => ({ name, stepsFor })),
  )[0];

const stepsOf = (context, packageJson, { name, stepsFor }) =>
  stepsFor(packageJson, {
    context,
    lockfile: readFileSync(join(context, name), 'utf8'),
  });

const runWithNode = (image) => [
  `FROM ${image}`,
  // Its own folder can't be written to: npm's cache and logs go where they can.
  'ENV NODE_ENV=production npm_config_cache=/tmp/.npm npm_config_update_notifier=false',
  // NOTE: npm passes SIGTERM on to the script's shell, and no further. bash becomes the
  // script's last command, so the app gets it and finishes its open requests; sh (dash)
  // dies alone, and the app is killed with them.
  'ENV npm_config_script_shell=bash',
  'WORKDIR /app',
  'COPY --from=build --chown=node:node /app ./',
  'USER node',
  'CMD ["npm", "start"]',
];

const runWithBun = (version) => [
  `FROM oven/bun:${version}-slim`,
  'ENV NODE_ENV=production HOME=/tmp',
  'WORKDIR /app',
  'COPY --from=build --chown=bun:bun /app ./',
  'USER bun',
  'CMD ["bun", "run", "start"]',
];

function planNodeApp({ context, buildArgs }, dir) {
  const packageJson = readPackageJson(context);
  const found = findPackageManager(context);
  if (!found) {
    throw new ActionError(
      `No lockfile in ${context} (package-lock.json, pnpm-lock.yaml, yarn.lock or bun.lock). Run \`npm install\` there and commit the package-lock.json it writes. If several apps share one in a folder above, add a Dockerfile`,
    );
  }

  const { install, build, prune } = stepsOf(context, packageJson, found);
  const base = `node:${nodeMajorOf(context, packageJson)}-slim`;
  return planApp({ context, buildArgs }, dir, {
    from: base,
    steps: [
      ...install,
      ...(typeof packageJson.scripts.build === 'string' ? [build] : []),
      prune,
    ],
    run: startsProgram(packageJson.scripts.start, ['bun', 'bunx'])
      ? runWithBun(bunVersionOf(context, packageJson))
      : runWithNode(base),
  });
}

// ========== The pages of an app in another language ==========

// Node.js, as its own image has it, in the stage of the other language.
function nodeSetup(context, packageJson) {
  const image = `node:${nodeMajorOf(context, packageJson)}-slim`;
  return [
    // What it needs of the system: Python's and Java's images don't have it.
    `RUN ldconfig -p | grep -q libatomic.so.1 || (${installing(['libatomic1'])})`,
    `COPY --from=${image} /usr/local/bin/node /usr/local/bin/`,
    `COPY --from=${image} /usr/local/lib/node_modules /usr/local/lib/node_modules`,
    'RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx',
  ];
}

// Its package.json makes their scripts and styles, and starts nothing: the app's folder
// gets what its build script makes, and nothing of Node.js is in the image it runs in.
// NOTE: after the language's own packages: Laravel's and Rails' styles are made of files
// that are in those.
function planPages(context) {
  const nothing = { setup: [], steps: [], warnings: [] };
  const text = readText(join(context, 'package.json'));
  if (text === null) {
    return nothing;
  }

  const packageJson = parsePackageJson(context, text);
  if (typeof packageJson?.scripts?.build !== 'string') {
    return {
      ...nothing,
      warnings: [
        'package.json isn’t used: it has no start script and no build script, and the app is in another language',
      ],
    };
  }

  const found = findPackageManager(context);
  if (!found) {
    return {
      ...nothing,
      warnings: [
        'package.json isn’t used: no lockfile says which packages its build script needs. If it makes something the app needs, run `npm install` there and commit the package-lock.json it writes',
      ],
    };
  }

  const { install, build } = stepsOf(context, packageJson, found);
  return {
    setup: nodeSetup(context, packageJson),
    steps: [...install, build, 'rm -rf node_modules'],
    warnings: [],
  };
}

// The packages of one of its folders, for the language's own build to use, and Node.js.
function planPackages(context, name) {
  const folder = join(context, name);
  const packageJson = parsePackageJson(
    folder,
    readText(join(folder, 'package.json')),
  );
  const found = findPackageManager(folder);
  if (!found) {
    return {
      setup: [],
      steps: [],
      warnings: [
        `The packages of ${name}/package.json aren’t installed: no lockfile says which ones. If the app’s pages need them, run \`npm install\` in ${name} and commit the package-lock.json it writes`,
      ],
    };
  }

  return {
    setup: nodeSetup(folder, packageJson),
    steps: stepsOf(folder, packageJson, found).install.map(
      (step) => `cd ${name} && ${step}`,
    ),
    warnings: [],
  };
}

export { planNodeApp, planPackages, planPages, startScriptOf };
