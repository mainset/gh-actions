// A Python app without a Dockerfile: its lockfile or requirements.txt says what
// it's installed with, and its Procfile how it's started.
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { planApp, readText } from './plan-files.mjs';
import { planPages } from './plan-node.mjs';
import { findByName } from './private-files.mjs';
import { startCommandOf } from './procfile.mjs';

// What packages have ready-made files for: the newest one comes a little later.
const DEFAULT_MINOR = 14;
const UV_VERSION = '0.14.0';
const POETRY_VERSION = '2.5.3';

// ========== Its version ==========

const MINORS = Array.from({ length: 40 }, (_, minor) => minor);

// Whether the newest 3.<minor> is what one part of a range asks for (">=3.12",
// "<4", "~=3.12", Poetry's "^3.12"). NOTE: which patch is never looked at, as an
// image always has the last one.
function isInRange(minor, part) {
  const { groups } =
    /^\s*(?<operator>[!<=>~]=|[<>^~]|)\s*(?<major>\d+)(?:\.(?<minor>\d+))?(?<patch>\.\d+)?/v.exec(
      part,
    ) ?? {};
  if (!groups) {
    return true;
  }

  const version = 300 + minor;
  const asked = Number(groups.major) * 100 + Number(groups.minor ?? 0);
  switch (groups.operator) {
    case '>=':
    case '>':
      return version >= asked;
    case '<':
    case '<=':
      return version < asked;
    case '!=':
      return version !== asked || Boolean(groups.patch);
    case '^':
      return version >= asked && version < 400;
    case '~=':
      return groups.patch ? version === asked : version >= asked;
    default:
      return groups.minor === undefined || version === asked;
  }
}

// `.python-version`, Heroku's `runtime.txt`, or the range in pyproject.toml, of
// which it's the default one, else the newest before it, else the oldest after it.
function pythonMinorOf(context) {
  const pinned = ['.python-version', 'runtime.txt']
    .map((name) =>
      /^\s*(?:c?python-)?3\.(?<minor>\d{1,2})\b/v.exec(
        readText(join(context, name)) ?? '',
      ),
    )
    .find(Boolean);
  if (pinned) {
    return Number(pinned.groups.minor);
  }

  const project = readText(join(context, 'pyproject.toml')) ?? '';
  const range =
    /^\s*(?:requires-python|python)\s*=\s*["'](?<range>[^"']+)/mv.exec(project)
      ?.groups.range;
  const wanted = MINORS.filter((minor) =>
    (range ?? '').split(',').every((part) => isInRange(minor, part)),
  );
  return (
    wanted.findLast((minor) => minor <= DEFAULT_MINOR) ??
    wanted[0] ??
    DEFAULT_MINOR
  );
}

// ========== Its packages ==========

const PACKAGES = '/opt/venv';

// How each installs what the app runs with, in a folder of its own that is taken
// over into the image. The tools themselves aren't.
const INSTALLERS = [
  {
    file: 'uv.lock',
    steps: [`pip install uv==${UV_VERSION}`, 'uv sync --locked --no-dev'],
  },
  {
    file: 'poetry.lock',
    steps: [
      'python -m venv /opt/poetry',
      `/opt/poetry/bin/pip install poetry==${POETRY_VERSION}`,
      `python -m venv ${PACKAGES}`,
      '/opt/poetry/bin/poetry install --only main',
    ],
  },
  {
    file: 'requirements.txt',
    steps: [
      `python -m venv ${PACKAGES}`,
      'pip install --requirement requirements.txt',
    ],
  },
];
const OTHER_MANIFESTS = ['pyproject.toml', 'Pipfile', 'setup.py'];

const isPythonApp = (context) =>
  [...INSTALLERS.map(({ file }) => file), ...OTHER_MANIFESTS].some((name) =>
    existsSync(join(context, name)),
  );

function installerOf(context) {
  const installer = INSTALLERS.find(({ file }) =>
    existsSync(join(context, file)),
  );
  if (!installer) {
    throw new ActionError(
      `Nothing in ${context} says which packages the app needs, with their versions: no uv.lock, poetry.lock or requirements.txt. Run \`uv lock\` or \`poetry lock\` there and commit the file it writes. With Pipenv: \`pipenv requirements > requirements.txt\``,
    );
  }

  return installer;
}

// ========== How it's started ==========

const EXAMPLES = [
  [/\bfastapi\b|\buvicorn\b/iv, 'uvicorn main:app --host 0.0.0.0 --port $PORT'],
  [/\bdjango\b/iv, 'gunicorn mysite.wsgi --bind 0.0.0.0:$PORT'],
  [/(?:)/v, 'gunicorn app:app --bind 0.0.0.0:$PORT'],
];

const startOf = (context, packages) =>
  startCommandOf(context, {
    example: EXAMPLES.find(([pattern]) => pattern.test(packages))[1],
    notAtRun: ['uvx', 'uv', 'poetry', 'pipenv'],
    inPlace: (used) =>
      `Leave it out: the packages’ own programs are found by their names (${used}: ${used === 'web' ? 'gunicorn app:app' : 'celery -A app worker'})`,
  });

// Django gathers the files of its pages in one folder, if its settings name one.
const gathersFiles = (context) =>
  existsSync(join(context, 'manage.py')) &&
  findByName(context, (name) => name.endsWith('.py'), {
    skipped: ['.git', 'node_modules', '.venv'],
  })
    .filter((path) => /settings/v.test(path))
    .some((path) => /^\s*STATIC_ROOT\b/mv.test(readText(join(context, path))));

// ========== The plan ==========

function planPythonApp({ context, buildArgs }, dir) {
  const { file, steps } = installerOf(context);
  const packages = [file, 'pyproject.toml']
    .map((name) => readText(join(context, name)) ?? '')
    .join('\n');
  const { command, warnings } = startOf(context, packages);
  const pages = planPages(context);
  // NOTE: the same image twice: a package that is compiled for a library which
  // isn't in it fails here, and not when the app starts.
  const base = `python:3.${pythonMinorOf(context)}-slim`;
  return planApp({ context, buildArgs }, dir, {
    from: base,
    setup: [
      'ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore',
      `ENV UV_PROJECT_ENVIRONMENT=${PACKAGES} UV_PYTHON=/usr/local/bin/python3 UV_PYTHON_DOWNLOADS=never`,
      // Read-only when it runs, so Python can't keep what it compiles then.
      'ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_NO_CACHE=1',
      `ENV VIRTUAL_ENV=${PACKAGES} PATH=${PACKAGES}/bin:$PATH`,
      ...pages.setup,
    ],
    steps: [
      ...steps,
      ...pages.steps,
      ...(gathersFiles(context)
        ? ['python manage.py collectstatic --noinput']
        : []),
    ],
    run: [
      `FROM ${base}`,
      // Where packages can keep a cache, and logs that aren't held back.
      `ENV PATH=${PACKAGES}/bin:$PATH HOME=/tmp PYTHONUNBUFFERED=1`,
      'WORKDIR /app',
      `COPY --from=build ${PACKAGES} ${PACKAGES}`,
      'COPY --from=build --chown=nobody:nogroup /app ./',
      'USER nobody',
      // NOTE: bash becomes the line's last command, so the app gets SIGTERM and
      // finishes its open requests; sh (dash) dies alone.
      `CMD ${JSON.stringify(['bash', '-c', command])}`,
    ],
    warnings: [...warnings, ...pages.warnings],
  });
}

export { isPythonApp, planPythonApp };
