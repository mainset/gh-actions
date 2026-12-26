// A Deno app without a Dockerfile: the start task in deno.json is what runs it, and
// deno.lock says with which packages.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import {
  NEEDS_SETTINGS_PATTERN,
  planApp,
  readText,
  startsProgram,
} from './plan-files.mjs';
import { startScriptOf } from './plan-node.mjs';

// NOTE: its images have no tag for the newest 2.
const DEFAULT_VERSION = '2.9.10';
const CONFIGS = ['deno.json', 'deno.jsonc'];
// What it has downloaded.
const PACKAGES = '/opt/deno';

const configOf = (context) =>
  CONFIGS.find((name) => existsSync(join(context, name)));

// Without its comments, and the commas before an end: Deno takes both. What is in quotes
// stays as it is.
const toJson = (text) =>
  text
    .replaceAll(
      /(?<quoted>"(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//gv,
      '$<quoted>',
    )
    .replaceAll(/(?<quoted>"(?:[^"\\]|\\.)*")|,(?=\s*[\]\}])/gv, '$<quoted>');

function readConfig(context) {
  const name = configOf(context);
  if (!name) {
    return {};
  }

  try {
    return JSON.parse(toJson(readText(join(context, name)))) ?? {};
  } catch {
    throw new ActionError(
      `${name} isn't JSON: ${context}. \`deno task\` there says where the mistake is`,
    );
  }
}

// `"start": "deno serve main.ts"`, or an object with the command in it.
const taskOf = ({ tasks }, name) => {
  const task = tasks?.[name];
  const command = typeof task === 'string' ? task : task?.command;
  return typeof command === 'string' ? command : null;
};

// NOTE: a deno.json without a start task may be for Deno's formatter, or an editor, in an
// app of another language.
const startsWithDeno = (context) =>
  taskOf(readConfig(context), 'start') !== null ||
  startsProgram(startScriptOf(context) ?? '', ['deno']) === 'deno';
const isDenoApp = (context) =>
  configOf(context) !== undefined || existsSync(join(context, 'deno.lock'));

// `.dvmrc`, or `deno 2.5.1` in .tool-versions, as Deno's own step for GitHub reads them.
const versionOf = (context) =>
  [
    ['.dvmrc', /^\s*v?(?<version>\d+\.\d+\.\d+)/v],
    ['.tool-versions', /^\s*deno\s+(?<version>\d+\.\d+\.\d+)/mv],
  ]
    .map(([name, pattern]) => pattern.exec(readText(join(context, name)) ?? ''))
    .find(Boolean)?.groups.version ?? DEFAULT_VERSION;

// ========== How it starts ==========

const START_PATTERN = /\bdeno\s+(?<how>run|serve)\s+(?<rest>[^;&\|]+)/v;
// A file of the app's, or a package that is a program.
// NOTE: it gets into a command of the build: nothing here means anything to a shell.
const PROGRAM_PATTERN =
  /^(?:(?:jsr|npm):[\w\-.\/@]+|(?!-)[\w\-.\/@]+\.[cm]?[jt]sx?)$/v;
// `-A`, `-N`, `-RNE`, `-P`: each lets it listen where it's told to.
const MAY_LISTEN_PATTERN =
  /^-(?:-allow-net|-allow-all|-permission-set|P|[A-Z]*[AN])/v;

function startOf(context, config) {
  // NOTE: Deno's own task comes first: `deno task start` takes it before the script.
  const start = taskOf(config, 'start') ?? startScriptOf(context);
  if (start === null) {
    throw new ActionError(
      'deno.json has no start task, which is what runs the app. Add one ("tasks": { "start": "deno run --allow-net --allow-env main.ts" }), or a Dockerfile',
    );
  }

  if (NEEDS_SETTINGS_PATTERN.test(start)) {
    throw new ActionError(
      'The start task needs a .env file (--env-file), and none is ever in the image. Leave it out, and set the app’s variables in the console',
    );
  }

  const { how, rest = '' } = START_PATTERN.exec(start)?.groups ?? {};
  const words = rest.split(/\s+/v);
  const at = words.findIndex((word) => PROGRAM_PATTERN.test(word));
  // NOTE: what comes after the program is told to it, and not to Deno.
  const options = at === -1 ? words : words.slice(0, at);
  // NOTE: without it, it may listen on Deno's own port only.
  if (
    how === 'serve' &&
    !options.some((word) => MAY_LISTEN_PATTERN.test(word))
  ) {
    throw new ActionError(
      'The start task runs deno serve without --allow-net, so Deno won’t let it listen on the port that the app’s settings name. Add it: "deno serve --allow-net main.ts"',
    );
  }

  return { program: words[at] ?? null };
}

// ========== The plan ==========

function planDenoApp({ context, buildArgs }, dir) {
  const config = readConfig(context);
  const { program } = startOf(context, config);
  const version = versionOf(context);
  const settings = `ENV DENO_DIR=${PACKAGES} DENO_NO_UPDATE_CHECK=1`;
  return planApp({ context, buildArgs }, dir, {
    from: `denoland/deno:${version}`,
    setup: [settings],
    steps: [
      // NOTE: `--frozen`: what isn't in the lockfile fails here, and Deno says what it is.
      'deno install --frozen',
      ...(taskOf(config, 'build') === null ? [] : ['deno task build']),
      // Packages that only its code names (`import "jsr:@std/async@1"`).
      // NOTE: after the build, which may have made the file.
      ...(program ? [`deno install --frozen --entrypoint ${program}`] : []),
    ],
    run: [
      `FROM denoland/deno:${version}`,
      `${settings} NODE_ENV=production HOME=/tmp`,
      'WORKDIR /app',
      `COPY --from=build --chown=deno:deno ${PACKAGES} ${PACKAGES}`,
      'COPY --from=build --chown=deno:deno /app ./',
      'USER deno',
      // NOTE: the image's own is for a container without an init, and says so each time.
      'ENTRYPOINT []',
      // Whatever port the code has. `deno task` passes SIGTERM on, and waits for the app.
      'CMD ["sh","-c","DENO_SERVE_ADDRESS=tcp:0.0.0.0:$PORT exec deno task start"]',
    ],
  });
}

export { isDenoApp, planDenoApp, startsWithDeno };
