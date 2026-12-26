// A Ruby app without a Dockerfile: Gemfile.lock says what it's installed with. Rails, and
// whatever has a config.ru, start by themselves; others say how in a Procfile.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { installSystemPackages, planApp, readText } from './plan-files.mjs';
import { planPages } from './plan-node.mjs';
import { startCommandOf } from './procfile.mjs';

const DEFAULT_VERSION = '4.0';
const PACKAGES = '/opt/bundle';

const isRubyApp = (context) => existsSync(join(context, 'Gemfile'));

// Rails writes a Dockerfile into each new app. It's for servers where an app can write into
// its own folder: here it ends before it starts, as `rails server` makes folders in tmp.
// NOTE: one that somebody has led to /tmp works.
const isRailsOwnDockerfile = (text) =>
  /^CMD \[(?:"\.\/bin\/thrust", )?"\.\/bin\/rails", "server"\]/mv.test(text) &&
  !/\/tmp\b/v.test(text);
const RAILS_DOCKERFILE_WARNING =
  'The Dockerfile that Rails wrote isn’t used, as its app can’t start here: it writes into its own folder, and only /tmp can be written to. The app is built without it. It prepared the database at each start: set `bundle exec rails db:prepare` as the release command in the app’s settings in the console. To use the Dockerfile all the same, add three lines before its CMD (USER root, RUN rm -rf tmp && ln -s /tmp tmp, USER 1000:1000), and set the variable HTTP_PORT to the app’s port';

// ========== Its version ==========

const versionIn = (text) =>
  /^\s*(?:ruby-)?(?<version>\d\.\d+(?:\.\d+)?)/v.exec(text ?? '')?.groups
    .version;
const minorOf = (version) => version?.split('.', 2).join('.');

// NOTE: Bundler refuses any other patch than the one the Gemfile names, so it gets that
// one. Else it's the last of its minor version: a newer patch is one with fewer holes.
function rubyVersionOf(context, gemfile) {
  const file = versionIn(readText(join(context, '.ruby-version')));
  const rule = /^\s*ruby[\s\(]+(?<rule>[^#\n]+)/mv.exec(gemfile)?.groups.rule;
  if (rule?.includes('file:')) {
    return file ?? DEFAULT_VERSION;
  }

  const { operator, version } =
    /["'](?<operator>~>|>=|=|)\s*(?<version>\d\.\d+(?:\.\d+)?)["']/v.exec(
      rule ?? '',
    )?.groups ?? {};
  if (version && operator !== '>=') {
    return operator === '~>' ? minorOf(version) : version;
  }

  const locked = /^RUBY VERSION\n\s+ruby (?<version>\d\.\d+)/mv.exec(
    readText(join(context, 'Gemfile.lock')),
  )?.groups.version;
  return minorOf(file) ?? locked ?? DEFAULT_VERSION;
}

// ========== Its packages ==========

// What some need of the system while they run. Building them needs more, which is in the
// larger image they are built in.
const SYSTEM_PACKAGES = {
  pg: 'libpq5',
  mysql2: 'libmariadb3',
  psych: 'libyaml-0-2',
  'ruby-vips': 'libvips42t64',
  rmagick: 'libmagickwand-7.q16-10',
};
const BUILT_WITH = { 'ruby-vips': 'libvips-dev' };

const gemsIn = (lock) =>
  new Set(
    [...lock.matchAll(/^ {4}(?<name>\S+) \(/gmv)].map(
      ({ groups }) => groups.name,
    ),
  );

const packagesFor = (gems, table) =>
  Object.keys(table)
    .filter((gem) => gems.has(gem))
    .map((gem) => table[gem]);

// ========== The plan ==========

function planRubyApp({ context, buildArgs }, dir) {
  const lock = readText(join(context, 'Gemfile.lock'));
  if (lock === null) {
    throw new ActionError(
      `Nothing in ${context} says which gems the app needs, with their versions: no Gemfile.lock. Run \`bundle lock --add-platform aarch64-linux x86_64-linux\` there and commit the file it writes`,
    );
  }

  const gems = gemsIn(lock);
  const isRails = gems.has('railties');
  const isRack = existsSync(join(context, 'config.ru')) && gems.has('puma');
  const { command, warnings } = startCommandOf(context, {
    usual:
      (isRails &&
        'bundle exec rails server --binding 0.0.0.0 --port $PORT --pid /tmp/server.pid') ||
      (isRack && 'bundle exec puma --bind tcp://0.0.0.0:$PORT'),
    example: 'bundle exec puma --bind tcp://0.0.0.0:$PORT',
  });
  const pages = planPages(context);
  const version = rubyVersionOf(context, readText(join(context, 'Gemfile')));
  const settings = [
    `ENV BUNDLE_PATH=${PACKAGES} BUNDLE_DEPLOYMENT=1 BUNDLE_WITHOUT=development:test`,
    'ENV RAILS_ENV=production RACK_ENV=production',
  ];
  return planApp({ context, buildArgs }, dir, {
    from: `ruby:${version}`,
    setup: [
      ...settings,
      ...installSystemPackages(packagesFor(gems, BUILT_WITH)),
      ...pages.setup,
    ],
    steps: [
      // NOTE: what it was downloaded with isn't kept: that may be a private address.
      `bundle install && rm -rf ${PACKAGES}/ruby/*/cache ${PACKAGES}/ruby/*/bundler/gems/*/.git`,
      ...pages.steps,
      // NOTE: the pages' own build has been: Rails would start it again.
      ...(isRails && (gems.has('sprockets') || gems.has('propshaft'))
        ? [
            'SECRET_KEY_BASE_DUMMY=1 SKIP_JS_BUILD=1 SKIP_CSS_BUILD=1 bundle exec rails assets:precompile',
          ]
        : []),
      // It doesn't start without folders of its own there, and keeps its cache in one.
      ...(isRails ? ['rm -rf tmp && ln -s /tmp tmp'] : []),
    ],
    run: [
      `FROM ruby:${version}-slim`,
      ...installSystemPackages(packagesFor(gems, SYSTEM_PACKAGES)),
      ...settings,
      // It can write to /tmp only. Its logs are what it prints, and it hands out the files
      // of its pages itself: what the ones before Rails 7.1 have to be told.
      'ENV HOME=/tmp BOOTSNAP_CACHE_DIR=/tmp/bootsnap RAILS_LOG_TO_STDOUT=1 RAILS_SERVE_STATIC_FILES=1',
      'WORKDIR /app',
      `COPY --from=build ${PACKAGES} ${PACKAGES}`,
      'COPY --from=build --chown=nobody:nogroup /app ./',
      'USER nobody',
      `CMD ${JSON.stringify(['bash', '-c', command])}`,
    ],
    warnings: [...warnings, ...pages.warnings],
  });
}

export {
  RAILS_DOCKERFILE_WARNING,
  isRailsOwnDockerfile,
  isRubyApp,
  planRubyApp,
};
