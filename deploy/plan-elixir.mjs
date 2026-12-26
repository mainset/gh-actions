// An Elixir app without a Dockerfile: a release, made as mix.exs and mix.lock say. In one
// of Phoenix's its web server starts, and its pages' files are made.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { planApp, readText } from './plan-files.mjs';
import { planPackages, planPages } from './plan-node.mjs';

const DEFAULT_VERSION = '1.20';
// Where Phoenix has its pages' scripts and styles.
const ASSETS = 'assets';

const isElixirApp = (context) => existsSync(join(context, 'mix.exs'));

// `elixir 1.19.3-otp-28` in .tool-versions, else what mix.exs asks for. It's the last patch
// of that version, which is the one with the fewest holes.
function versionOf(context, project) {
  const { version, otp = '' } =
    /^\s*elixir\s+(?<version>1\.\d+)(?:\.\d+)?(?<otp>-otp-\d+)?/mv.exec(
      readText(join(context, '.tool-versions')) ?? '',
    )?.groups ?? {};
  if (version) {
    return `${version}${otp}`;
  }

  // NOTE: "~> 1.17" is any later 1.x too, and "~> 1.17.2" only that one's patches.
  return (
    /^\s*elixir:\s*"(?:~>|==)?\s*(?<version>1\.\d+)\.\d+"/mv.exec(project)
      ?.groups.version ?? DEFAULT_VERSION
  );
}

// A command of the project's own (`aliases` in mix.exs).
const hasCommand = (project, name) =>
  new RegExp(
    `^\\s*(?:"${name.replace('.', '\\.')}":|\\{:"${name.replace('.', '\\.')}",)`,
    'mv',
  ).test(project);

function planElixirApp({ context, buildArgs }, dir) {
  if (!existsSync(join(context, 'mix.lock'))) {
    throw new ActionError(
      `Nothing in ${context} says which versions of its packages the app needs: no mix.lock. Run \`mix deps.get\` there and commit the file it writes`,
    );
  }

  const project = readText(join(context, 'mix.exs'));
  const version = versionOf(context, project);
  const pages = existsSync(join(context, ASSETS, 'package.json'))
    ? planPackages(context, ASSETS)
    : planPages(context);
  return planApp({ context, buildArgs }, dir, {
    // What Mix fetched and made on somebody's computer.
    dockerignore: `${readText(join(context, '.dockerignore')) ?? ''}\n_build\ndeps`,
    from: `elixir:${version}`,
    setup: [
      'ENV MIX_ENV=prod',
      'RUN mix local.hex --force && mix local.rebar --force',
      ...pages.setup,
    ],
    steps: [
      'mix deps.get --only prod --check-locked',
      'mix deps.compile',
      ...pages.steps,
      // NOTE: first: Phoenix takes scripts and styles from the compiled pages, too.
      'mix compile',
      ...['assets.setup', 'assets.deploy']
        .filter((name) => hasCommand(project, name))
        .map((name) => `mix ${name}`),
      'mix release --path /out',
      // Settings among the files it brings along (`priv`).
      "find /out -name '.env*' -prune -exec rm -rf {} +",
    ],
    run: [
      // NOTE: the same system: Erlang and what was compiled are in the release.
      `FROM elixir:${version}-slim`,
      // It has none, and without them no other server can be asked by https.
      'COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/',
      // It can write to /tmp only. No other program is to join it, so it opens no port for
      // that.
      'ENV PHX_SERVER=true RELEASE_TMP=/tmp RELEASE_DISTRIBUTION=none ERL_CRASH_DUMP_SECONDS=0 HOME=/tmp',
      // !IMPORTANT: Erlang waits for work by asking for it all the time, on processors that
      // aren't its own here. Measured with a new Phoenix app at half a processor, in gVisor: it
      // starts in 4.6 seconds and not in 8.2, and a request takes 2.2 ms of CPU, not 3.1.
      // `+Q`: room for as many connections as anybody has, and not for a million.
      'ENV ERL_AFLAGS="+Q 65536 +sbwt none +sbwtdcpu none +sbwtdio none"',
      'WORKDIR /app',
      'COPY --from=build --chown=nobody:nogroup /out ./',
      // Whatever the release's name is, its program is `app`.
      `RUN ln -s "$(grep -l '^RELEASE_NAME=' /app/bin/* | head -n 1)" /usr/local/bin/app`,
      'USER nobody',
      'CMD ["app","start"]',
    ],
    warnings: [
      ...(existsSync(join(context, 'Procfile'))
        ? [
            'The Procfile isn’t read for an Elixir app: its release starts by itself. If it’s to start in another way, set the command in the app’s settings in the console',
          ]
        : []),
      ...pages.warnings,
    ],
  });
}

export { isElixirApp, planElixirApp };
