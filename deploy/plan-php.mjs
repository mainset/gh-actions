// A PHP app without a Dockerfile: Composer's files say what it's installed with, and
// Apache, with PHP in it, serves the folder its index.php is in.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { installSystemPackages, planApp, readText } from './plan-files.mjs';
import { planPages } from './plan-node.mjs';
import { startCommandOf } from './procfile.mjs';

// What extensions and packages work with: the newest one comes a little later.
const DEFAULT_MINOR = 5;
const COMPOSER_IMAGE = 'composer:2.11';

// ========== The folder its pages are in ==========

const FOLDERS = ['public', 'web', '.'];

const rootOf = (context) =>
  FOLDERS.find((folder) => existsSync(join(context, folder, 'index.php')));

const isPhpApp = (context) =>
  existsSync(join(context, 'composer.json')) || Boolean(rootOf(context));

// ========== Its version ==========

const MINORS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

// Whether the last 8.<minor> is what one part of a range asks for (`^8.2`, `>=8.3`,
// `~8.4.0`, `8.4.*`). NOTE: which patch is never looked at, as an image has the last one.
function isInRange(minor, part) {
  const { operator, major, asked, patch } =
    /^\s*(?<operator>[!<>]=?|[=^~]|)\s*v?(?<major>\d+)(?:\.(?<asked>\d+))?(?<patch>\.(?:\d+|\*))?/v.exec(
      part,
    )?.groups ?? {};
  if (major === undefined) {
    return true;
  }

  const version = 80 + minor;
  const wanted = Number(major) * 10 + Number(asked ?? 0);
  switch (operator) {
    case '>=':
    case '>':
      return version >= wanted;
    case '<':
    case '<=':
      return operator === '<=' && !patch ? version <= wanted : version < wanted;
    case '!=':
      return version !== wanted || Boolean(patch);
    case '^':
      return version >= wanted && Math.floor(wanted / 10) === 8;
    case '~':
      return patch ? version === wanted : version >= wanted && major === '8';
    default:
      return asked === undefined ? major === '8' : version === wanted;
  }
}

// The default one if the range has it, else the newest before it, else the oldest after.
function phpMinorOf({ config, require: required }) {
  const range = config?.platform?.php ?? required?.php ?? '';
  const wanted = MINORS.filter((minor) =>
    range
      .split(/\s*\|\|?\s*/v)
      .some((either) =>
        either
          .split(/[,\s]+(?=[!\d<=>^v~])/v)
          .every((part) => isInRange(minor, part)),
      ),
  );
  if (wanted.length === 0) {
    throw new ActionError(
      `composer.json asks for PHP ${range}, and only PHP 8 works without a Dockerfile`,
    );
  }

  return wanted.findLast((minor) => minor <= DEFAULT_MINOR) ?? wanted[0];
}

// ========== Its extensions ==========

// What PHP's image has already.
const BUILT_IN = new Set(
  'core ctype curl date dom fileinfo filter hash iconv json lexbor libxml mbstring mysqlnd openssl pcre pdo pdo_sqlite phar posix random readline reflection session simplexml sodium spl sqlite3 standard tokenizer uri xml xmlreader xmlwriter zend-opcache zlib'.split(
    ' ',
  ),
);
// What each other one is built with, and what it needs while it runs.
const EXTENSIONS = {
  bcmath: {},
  calendar: {},
  exif: {},
  ftp: {},
  gd: {
    build: ['libfreetype-dev', 'libjpeg-dev', 'libpng-dev', 'libwebp-dev'],
    run: ['libfreetype6', 'libjpeg62-turbo', 'libpng16-16t64', 'libwebp7'],
    options: '--with-freetype --with-jpeg --with-webp',
  },
  gettext: {},
  gmp: { build: ['libgmp-dev'], run: ['libgmp10'] },
  intl: { build: ['libicu-dev'], run: ['libicu76'] },
  mysqli: {},
  pcntl: {},
  pdo_mysql: {},
  pdo_pgsql: { build: ['libpq-dev'], run: ['libpq5'] },
  pgsql: { build: ['libpq-dev'], run: ['libpq5'] },
  soap: { build: ['libxml2-dev'] },
  sockets: {},
  zip: { build: ['libzip-dev'], run: ['libzip5'] },
};
// From PHP's own collection, and not part of PHP.
const FROM_PECL = { apcu: 'apcu', redis: 'redis' };
// Every app gets these: a database is an address in its settings, which nobody needs to
// have written in composer.json, and a worker that is stopped finishes what it does.
const ALWAYS = ['mysqli', 'pcntl', 'pdo_mysql', 'pdo_pgsql'];

function extensionsOf(composer, lock) {
  const asked = [composer, ...(lock?.packages ?? [])]
    .flatMap(({ require: required }) => Object.keys(required ?? {}))
    .filter((name) => /^ext-/iv.test(name))
    .map((name) => name.slice(4).toLowerCase());
  const names = [...new Set([...ALWAYS, ...asked])].filter(
    (name) => !BUILT_IN.has(name),
  );
  const unknown = names.filter(
    (name) =>
      !Object.hasOwn(EXTENSIONS, name) && !Object.hasOwn(FROM_PECL, name),
  );
  if (unknown.length > 0) {
    throw new ActionError(
      `Without a Dockerfile, PHP has no extension ${unknown.join(', ')}, which composer.json or a package of the app asks for. Add a Dockerfile that installs it`,
    );
  }

  return names.toSorted();
}

const FOLDER_OF_EXTENSIONS = '/usr/local/lib/php/extensions/';
const FOLDER_OF_SETTINGS = '/usr/local/etc/php/conf.d/';

// PHP with the app's extensions, for building it and for running it.
// NOTE: they are built in an image of their own, as that takes half of a system.
function phpWith(image, names) {
  const own = names.filter((name) => Object.hasOwn(EXTENSIONS, name));
  const others = names.filter((name) => Object.hasOwn(FROM_PECL, name));
  const packagesFor = (when) => [
    ...new Set(own.flatMap((name) => EXTENSIONS[name][when] ?? [])),
  ];
  return [
    `FROM ${image} AS extensions`,
    ...installSystemPackages(packagesFor('build')),
    ...own
      .filter((name) => EXTENSIONS[name].options)
      .map(
        (name) =>
          `RUN docker-php-ext-configure ${name} ${EXTENSIONS[name].options}`,
      ),
    `RUN docker-php-ext-install -j$(nproc) ${own.join(' ')}`,
    ...(others.length > 0
      ? [
          `RUN pecl install ${others.map((name) => FROM_PECL[name]).join(' ')} && docker-php-ext-enable ${others.join(' ')}`,
        ]
      : []),
    '',
    `FROM ${image} AS php`,
    ...installSystemPackages(packagesFor('run')),
    `COPY --from=extensions ${FOLDER_OF_EXTENSIONS} ${FOLDER_OF_EXTENSIONS}`,
    `COPY --from=extensions ${FOLDER_OF_SETTINGS} ${FOLDER_OF_SETTINGS}`,
    '',
  ];
}

// ========== The web server ==========

// NOTE: each visitor who is being answered has a process of Apache's, with the memory
// PHP takes for them: more at once than there's memory for, and all of them end.
const MAX_AT_ONCE = 20;

/* eslint-disable no-template-curly-in-string -- Apache's own */
const apacheSettings = (root, { hasRouter }) => [
  'ServerName localhost',
  'ServerTokens Prod',
  'Listen ${PORT}',
  'StartServers 2',
  'MinSpareServers 1',
  'MaxSpareServers 4',
  'ServerLimit ${WEB_CONCURRENCY}',
  'MaxRequestWorkers ${WEB_CONCURRENCY}',
  // One that waits for the proxy's next request would be one that answers nobody.
  'KeepAlive Off',
  // The visitor came by https: the app makes its links with it.
  'SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
  `DocumentRoot ${root}`,
  `<Directory ${root}>`,
  '  Options FollowSymLinks',
  '  AllowOverride All',
  '  Require all granted',
  '  DirectoryIndex index.php index.html',
  // What is no file is for the app to say something about.
  ...(hasRouter ? ['  FallbackResource /index.php'] : []),
  '</Directory>',
  // !SECURITY: where the whole folder is served, so is what isn't a page.
  'RedirectMatch 404 "/\\.(?!well-known/)"',
  'RedirectMatch 404 "^/(?:vendor|node_modules)/"',
  'RedirectMatch 404 "^/(?:composer\\.(?:json|lock)|package(?:-lock)?\\.json|Procfile)$"',
];

/* eslint-enable no-template-curly-in-string */

const PHP_SETTINGS = [
  // The app's variables are in $_ENV too, where frameworks look for theirs.
  'variables_order=EGPCS',
  // Its files never change while it runs.
  'opcache.validate_timestamps=0',
  'expose_php=Off',
  'log_errors=On',
  'error_log=/dev/stderr',
  // 2 MB by itself: less than a photo.
  'upload_max_filesize=32M',
  'post_max_size=33M',
];

const writeLines = (path, lines) =>
  `RUN printf '%s\\n' ${lines.map((line) => `'${line}'`).join(' ')} > ${path}`;

// ========== What its framework needs ==========

const LARAVEL_STORAGE = '/tmp/storage';
const LARAVEL_FOLDERS =
  'app framework/cache/data framework/sessions framework/views logs'
    .split(' ')
    .map((folder) => `${LARAVEL_STORAGE}/${folder}`)
    .join(' ');

// The names of what a .env sets, but for those that are set here.
const namesOfSettings = (text) =>
  [...text.matchAll(/^\s*(?:export\s+)?(?<name>[A-Z_]\w*)\s*=/gimv)]
    .map(({ groups }) => groups.name)
    .filter((name) => !/^APP_(?:ENV|DEBUG|SHARE_DIR)$/v.test(name));

const FRAMEWORKS = [
  {
    name: 'laravel/framework',
    // It writes what it makes of its pages: /tmp is the only place it can.
    run: [
      `ENV LARAVEL_STORAGE_PATH=${LARAVEL_STORAGE} LOG_CHANNEL=stderr`,
      `ENTRYPOINT ${JSON.stringify(['bash', '-c', `mkdir -p ${LARAVEL_FOLDERS} && exec "$@"`, 'app'])}`,
    ],
  },
  {
    name: 'symfony/framework-bundle',
    setup: ['ENV APP_ENV=prod APP_DEBUG=0'],
    stepsFor: (packages) =>
      packages.has('symfony/asset-mapper')
        ? ['php bin/console asset-map:compile']
        : [],
    run: ['ENV APP_ENV=prod APP_DEBUG=0 APP_SHARE_DIR=/tmp/share'],
    // It doesn't start without the file, and it's in no image: its settings are variables.
    files: ['RUN touch .env'],
    warningsFor(context) {
      const names = namesOfSettings(readText(join(context, '.env')) ?? '');
      return names.length > 0
        ? [
            `Symfony’s .env is in no image, so what it says has to be in the app’s variables in the console: ${names.join(', ')}. If one is missing, the app answers with an error and doesn’t print why`,
          ]
        : [];
    },
  },
];

// ========== The plan ==========

function readComposer(context, name) {
  const text = readText(join(context, name));
  try {
    return text === null ? null : JSON.parse(text);
  } catch {
    throw new ActionError(
      `${name} isn't JSON: ${context}. \`composer validate\` there says where the mistake is`,
    );
  }
}

function planPhpApp({ context, buildArgs }, dir) {
  const composer = readComposer(context, 'composer.json');
  const lock = readComposer(context, 'composer.lock');
  if (composer && !lock) {
    throw new ActionError(
      `Nothing in ${context} says which versions of its packages the app needs: no composer.lock. Run \`composer update\` there and commit the file it writes`,
    );
  }

  const packages = new Set((lock?.packages ?? []).map(({ name }) => name));
  const {
    setup = [],
    stepsFor = () => [],
    run = [],
    files = [],
    warningsFor = () => [],
  } = FRAMEWORKS.find(({ name }) => packages.has(name)) ?? {};
  const folder = rootOf(context);
  const { command, warnings } = startCommandOf(context, {
    usual: folder && 'apache2-foreground',
    example: 'php server.php',
  });
  const pages = planPages(context);
  const root = join('/app', folder ?? '.');
  return planApp({ context, buildArgs }, dir, {
    before: phpWith(
      `php:8.${phpMinorOf(composer ?? {})}-apache-trixie`,
      extensionsOf(composer ?? {}, lock),
    ),
    from: 'php',
    setup: [
      ...(composer
        ? [
            ...installSystemPackages(['git', 'unzip']),
            `COPY --from=${COMPOSER_IMAGE} /usr/bin/composer /usr/local/bin/composer`,
            'ENV COMPOSER_ALLOW_SUPERUSER=1',
          ]
        : []),
      ...setup,
      ...pages.setup,
    ],
    steps: [
      ...(composer
        ? [
            'composer install --no-dev --no-interaction --no-progress --optimize-autoloader',
          ]
        : []),
      ...pages.steps,
      ...stepsFor(packages),
    ],
    run: [
      'FROM php',
      writeLines(`${FOLDER_OF_SETTINGS}app.ini`, PHP_SETTINGS),
      writeLines(
        '/etc/apache2/ports.conf',
        apacheSettings(root, { hasRouter: Boolean(composer) }),
      ),
      'RUN mv "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini" && a2dissite 000-default && a2disconf other-vhosts-access-log && a2enmod rewrite headers',
      `ENV PORT=8080 WEB_CONCURRENCY=${MAX_AT_ONCE} HOME=/tmp`,
      'ENV APACHE_RUN_DIR=/tmp/apache2 APACHE_LOCK_DIR=/tmp/apache2 APACHE_PID_FILE=/tmp/apache2/apache2.pid',
      'WORKDIR /app',
      'COPY --from=build --chown=www-data:www-data /app ./',
      ...files,
      'USER www-data',
      ...run,
      `CMD ${JSON.stringify(command === 'apache2-foreground' ? [command] : ['bash', '-c', command])}`,
    ],
    warnings: [...warningsFor(context), ...warnings, ...pages.warnings],
  });
}

export { isPhpApp, planPhpApp };
