// A Go app without a Dockerfile: one program, built from go.mod, and the folder it
// may read its pages from.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { isFolder, planApp, readText } from './plan-files.mjs';
import { planPages } from './plan-node.mjs';
import { listPaths } from './private-files.mjs';

// Go's own support ends with the second version after it, and a newer one builds
// what an older one did: go.mod says the oldest that's enough.
const DEFAULT_MINOR = 27;

const isGoApp = (context) => existsSync(join(context, 'go.mod'));

function goMinorOf(context) {
  const { minor } =
    /^go\s+1\.(?<minor>\d+)/mv.exec(readText(join(context, 'go.mod')))
      ?.groups ?? {};
  return Math.max(Number(minor ?? 0), DEFAULT_MINOR);
}

// NOTE: a file that `go run` starts by its name is no part of the program.
const isProgram = (folder) =>
  readdirSync(folder)
    .filter((name) => name.endsWith('.go') && !name.endsWith('_test.go'))
    .map((name) => readText(join(folder, name)))
    .some(
      (text) =>
        /^package\s+main\b/mv.test(text) &&
        !/^\/\/go:build\s+ignore\b/mv.test(text),
    );

// The folder's own, or the only one in `cmd/`.
function programOf(context) {
  if (isProgram(context)) {
    return '.';
  }

  const commands = join(context, 'cmd');
  const names = isFolder(commands)
    ? readdirSync(commands).filter(
        (name) =>
          isFolder(join(commands, name)) && isProgram(join(commands, name)),
      )
    : [];
  if (names.length === 0) {
    throw new ActionError(
      `No program to build: there is no package main in ${context}, or in a folder of its cmd. Add a Dockerfile, or say with context where the program's go.mod is`,
    );
  }

  if (names.length > 1) {
    throw new ActionError(
      `Several programs are in cmd, and nothing says which one is the app: ${listPaths(names)}. Add a Dockerfile that builds it`,
    );
  }

  return `./cmd/${names[0]}`;
}

function planGoApp({ context, buildArgs }, dir) {
  const program = programOf(context);
  const pages = planPages(context);
  return planApp({ context, buildArgs }, dir, {
    from: `golang:1.${goMinorOf(context)}`,
    // Nothing of the system's is in the image it runs in.
    setup: ['ENV CGO_ENABLED=0', ...pages.setup],
    steps: [
      // NOTE: first, as the program may have them in it (go:embed).
      ...pages.steps,
      JSON.stringify(['go', 'build', '-trimpath', '-o', '/out/app', program]),
    ],
    run: [
      // Certificates, time zones and a user without rights: no shell, no packages.
      'FROM gcr.io/distroless/static-debian13:nonroot',
      'WORKDIR /app',
      'COPY --from=build --chown=nonroot:nonroot /app ./',
      'COPY --from=build /out/app /usr/local/bin/app',
      'USER nonroot',
      'CMD ["/usr/local/bin/app"]',
    ],
    warnings: [
      ...(existsSync(join(context, 'Procfile'))
        ? [
            'The Procfile isn’t read for a Go app: its program starts without arguments. If it needs some, set the command in the app’s settings in the console',
          ]
        : []),
      ...pages.warnings,
    ],
  });
}

export { isGoApp, planGoApp };
