// A Rust app without a Dockerfile: one program, built from Cargo.toml, and the folder it
// may read its pages from.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { isFolder, planApp, readText } from './plan-files.mjs';
import { planPages } from './plan-node.mjs';
import { listPaths } from './private-files.mjs';

// NOTE: a newer one builds what an older one did, and only the newest is looked after.
// Another one in `rust-toolchain.toml` is fetched by it, and used.
const RUST_IMAGE = 'rust:1-trixie';

const isRustApp = (context) => existsSync(join(context, 'Cargo.toml'));

// The parts of Cargo.toml, each with its name: `package`, `[bin]`.
const partsOf = (manifest) =>
  manifest
    .split(/^\s*\[(?=[\w\[])/mv)
    .slice(1)
    .map((text) => ({
      name: /^(?<name>\[?[^\[\]\n]+\]?)\]/v.exec(text)?.groups.name,
      text,
    }));

const valueIn = (text, key) =>
  new RegExp(`^\\s*${key}\\s*=\\s*["'](?<value>[^"']+)`, 'mv').exec(text)
    ?.groups.value;

// The programs it has, by Cargo's own rules: those it names, `src/main.rs`, and each file
// or folder of `src/bin`.
function programsOf(context, parts) {
  const project = parts.find(({ name }) => name === 'package');
  const named = parts
    .filter(({ name }) => name === '[bin]')
    .map(({ text }) => valueIn(text, 'name'));
  const folder = join(context, 'src', 'bin');
  const found = [
    ...named,
    ...(existsSync(join(context, 'src', 'main.rs')) && named.length === 0
      ? [valueIn(project?.text ?? '', 'name')]
      : []),
    ...(isFolder(folder)
      ? readdirSync(folder)
          .filter(
            (name) =>
              name.endsWith('.rs') || existsSync(join(folder, name, 'main.rs')),
          )
          .map((name) => name.replace(/\.rs$/v, ''))
      : []),
  ];
  return [...new Set(found.filter(Boolean))];
}

function programOf(context) {
  const manifest = readText(join(context, 'Cargo.toml'));
  const parts = partsOf(manifest);
  const usual = valueIn(
    parts.find(({ name }) => name === 'package')?.text ?? '',
    'default-run',
  );
  if (usual) {
    return usual;
  }

  const programs = programsOf(context, parts);
  if (programs.length === 0) {
    throw new ActionError(
      `No program to build: Cargo.toml in ${context} has no src/main.rs beside it. Add a Dockerfile, or say with context where the program's Cargo.toml is`,
    );
  }

  if (programs.length > 1) {
    throw new ActionError(
      `Cargo.toml has several programs, and nothing says which one is the app: ${listPaths(programs)}. Name it as default-run in its [package]`,
    );
  }

  return programs[0];
}

function planRustApp({ context, buildArgs }, dir) {
  if (!existsSync(join(context, 'Cargo.lock'))) {
    throw new ActionError(
      `Nothing in ${context} says which versions of its packages the app needs: no Cargo.lock. Run \`cargo generate-lockfile\` there and commit the file it writes`,
    );
  }

  const program = programOf(context);
  const pages = planPages(context);
  return planApp({ context, buildArgs }, dir, {
    from: RUST_IMAGE,
    // What it makes on the way is larger than the app by far.
    setup: ['ENV CARGO_TARGET_DIR=/tmp/target', ...pages.setup],
    steps: [
      ...pages.steps,
      JSON.stringify([
        'cargo',
        'build',
        '--release',
        '--locked',
        '--bin',
        program,
      ]),
      JSON.stringify([
        'install',
        '-D',
        `/tmp/target/release/${program}`,
        '/out/app',
      ]),
    ],
    run: [
      // The system's own library, OpenSSL, certificates and a user without rights: no
      // shell, no packages.
      'FROM gcr.io/distroless/cc-debian13:nonroot',
      'WORKDIR /app',
      'COPY --from=build --chown=nonroot:nonroot /app ./',
      'COPY --from=build /out/app /usr/local/bin/app',
      'USER nonroot',
      'CMD ["/usr/local/bin/app"]',
    ],
    warnings: [
      ...(existsSync(join(context, 'Procfile'))
        ? [
            'The Procfile isn’t read for a Rust app: its program starts without arguments. If it needs some, set the command in the app’s settings in the console',
          ]
        : []),
      ...pages.warnings,
    ],
  });
}

export { isRustApp, planRustApp };
