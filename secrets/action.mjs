// mainset/gh-actions/secrets — fetches one msSecrets group into a GitHub Actions
// job, with the job's OIDC token: GitHub's signed statement of which
// repository, ref, environment and workflow is running. msSecrets checks it
// against the group's CI access and answers with the group's secrets
// (services/ms-hosting/docs/secrets/github-actions.md in mainset's api repo).
//
// Every value is masked before anything else is done with it. Nothing here
// prints a value, and errors carry the API's code and message only.
//
// index.mjs and post.mjs run it. Importing it does nothing, so its tests can.
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { createWorkflowCommands } from './workflow-commands.mjs';

const GROUP_ID_PATTERN = /^sgr_[a-z0-9]{8,64}$/v;
// An environment variable name, as msSecrets allows them.
const NAME_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/v;

// Names that would change how the runner, a shell or a language runtime
// behaves in the steps after this one: exported, one could run code of its
// own choosing in them. msSecrets never makes such a group by accident; this
// is so that not even a compromised API could. With `export: files` they're
// just files.
const RUNNER_NAME = /^(?:GITHUB_|RUNNER_|ACTIONS_|INPUT_|STATE_|LD_|DYLD_)/v;
const PROCESS_NAMES = new Set([
  'BASH_ENV',
  'BASHOPTS',
  'CDPATH',
  'ENV',
  'GIT_ASKPASS',
  'GIT_CONFIG_GLOBAL',
  'GIT_EXEC_PATH',
  'GIT_SSH_COMMAND',
  'HOME',
  'IFS',
  'JAVA_TOOL_OPTIONS',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PATH',
  'PERL5LIB',
  'PERL5OPT',
  'PROMPT_COMMAND',
  'PS4',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYLIB',
  'RUBYOPT',
  'SHELL',
  'SHELLOPTS',
  '_JAVA_OPTIONS',
]);

const isUnsafeToExport = (name) =>
  RUNNER_NAME.test(name) || PROCESS_NAMES.has(name);

// A group's name or tier, as msSecrets makes them. Anything else isn't printed:
// text from the answer could be a command to the runner.
const LABEL_PATTERN = /^[a-z0-9_\-]{1,64}$/v;
const isLabel = (text) => typeof text === 'string' && LABEL_PATTERN.test(text);

const ATTEMPTS = 3;
const RETRY_DELAYS_MS = [2000, 5000];
const REQUEST_TIMEOUT_MS = 30_000;

class ActionError extends Error {}

// Something else answered (a proxy's page), or the answer was cut short.
class NotJsonError extends ActionError {}

function readInputs(env) {
  const group = (env.INPUT_GROUP ?? '').trim();
  const exportTo = (env.INPUT_EXPORT ?? '').trim() || 'env';
  const apiUrl = (
    (env['INPUT_API-URL'] ?? '').trim() || 'https://api.mainset.io'
  ).replace(/\/+$/v, '');

  if (!GROUP_ID_PATTERN.test(group)) {
    throw new ActionError(
      'group must be a secret group id (sgr_…), as the console shows it',
    );
  }

  if (exportTo !== 'env' && exportTo !== 'files') {
    throw new ActionError('export must be env or files');
  }

  let url;
  try {
    url = new URL(apiUrl);
  } catch {
    throw new ActionError('api-url must be a URL');
  }

  // NOTE: http only for a local test server — a token and values never go
  // over plain http to anywhere else.
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    throw new ActionError('api-url must be https');
  }

  return { group, exportTo, apiUrl };
}

// NOTE: the parser's own message quotes the text around the mistake, which can
// be a value that isn't masked yet: it's never passed on.
async function readJson(response, answer) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new NotJsonError(`${answer} isn't JSON`);
  }
}

// A fresh OIDC token for msSecrets' audience. msSecrets takes each token once,
// so every attempt asks for a new one.
async function requestOidcToken({ env, commands, fetch }, audience) {
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw new ActionError(
      'No OIDC token for this job: give it `permissions: id-token: write`',
    );
  }

  const url = new URL(requestUrl);
  url.searchParams.set('audience', audience);
  const response = await fetch(url, {
    headers: { Authorization: `bearer ${requestToken}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new ActionError(
      `GitHub didn't issue an OIDC token (HTTP ${response.status})`,
    );
  }

  const { value } = await readJson(response, "GitHub's OIDC answer");
  if (typeof value !== 'string' || value.length === 0) {
    throw new ActionError("GitHub's OIDC answer has no token");
  }

  // NOTE: never printed — masked in case a later step's debug output would.
  commands.mask(value);
  return value;
}

const isRetryableStatus = (status) =>
  status === 502 || status === 503 || status === 504;

async function apiError(response) {
  let code = `http_${response.status}`;
  let message = response.statusText;
  try {
    const body = await response.json();
    if (typeof body?.error?.code === 'string') {
      code = body.error.code;
    }

    if (typeof body?.error?.message === 'string') {
      message = body.error.message;
    }
  } catch {
    // Not JSON: the status says enough.
  }

  return new ActionError(`msSecrets refused: ${code} — ${message}`);
}

// The group's secrets, as checked here: every name an environment variable
// name, every value a string, no name twice.
function readSecrets(body) {
  const secrets = body?.secrets;
  if (!Array.isArray(secrets)) {
    throw new ActionError("msSecrets' answer has no secrets");
  }

  const names = new Set();
  return secrets.map((secret) => {
    const { name, value } = secret ?? {};
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      throw new ActionError("msSecrets' answer has a name that isn't one");
    }

    if (typeof value !== 'string') {
      throw new ActionError(`msSecrets' answer has no value for ${name}`);
    }

    if (names.has(name)) {
      throw new ActionError(`msSecrets' answer has ${name} twice`);
    }

    names.add(name);
    return { name, value };
  });
}

async function fetchGroup(job, { group, apiUrl }) {
  const { commands, fetch, sleep } = job;
  const audience = `${apiUrl}/secrets`;
  for (let attempt = 1; ; attempt += 1) {
    let response;
    try {
      // eslint-disable-next-line no-await-in-loop -- one attempt after another
      const token = await requestOidcToken(job, audience);
      // eslint-disable-next-line no-await-in-loop -- one attempt after another
      response = await fetch(`${apiUrl}/secrets/v1/ci/github`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'User-Agent': 'mainset-gh-actions-secrets',
        },
        body: JSON.stringify({ group_id: group }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (cause) {
      const isAnswer = cause instanceof ActionError;
      const isFinal = isAnswer && !(cause instanceof NotJsonError);
      if (isFinal || attempt >= ATTEMPTS) {
        throw isAnswer
          ? cause
          : new ActionError(`Couldn't reach msSecrets: ${cause.message}`);
      }

      commands.info(
        `${isAnswer ? cause.message : "msSecrets didn't answer"}, trying again (${attempt}/${ATTEMPTS})`,
      );
      // eslint-disable-next-line no-await-in-loop -- backing off
      await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 5000);
      continue;
    }

    if (response.ok) {
      // eslint-disable-next-line no-await-in-loop -- the loop ends here
      const body = await readJson(response, "msSecrets' answer");
      const secrets = readSecrets(body);
      // !IMPORTANT: masked before anything else happens with them.
      for (const { value } of secrets) {
        commands.mask(value);
      }

      return { group: body.group, secrets };
    }

    if (!isRetryableStatus(response.status) || attempt >= ATTEMPTS) {
      // eslint-disable-next-line no-await-in-loop -- the loop ends here
      throw await apiError(response);
    }

    // eslint-disable-next-line no-await-in-loop -- drain before retrying
    await response.body?.cancel();
    commands.info(
      `msSecrets is unavailable (HTTP ${response.status}), trying again (${attempt}/${ATTEMPTS})`,
    );
    // eslint-disable-next-line no-await-in-loop -- backing off
    await sleep(RETRY_DELAYS_MS[attempt - 1] ?? 5000);
  }
}

function exportToEnv({ commands }, secrets) {
  const unsafe = secrets.filter(({ name }) => isUnsafeToExport(name));
  if (unsafe.length > 0) {
    throw new ActionError(
      `Not exported as environment variables, as they change how later steps run: ${unsafe
        .map(({ name }) => name)
        .join(', ')}. Use export: files for them.`,
    );
  }

  for (const { name, value } of secrets) {
    commands.exportVariable(name, value);
  }
}

const FOLDER_PREFIX = 'mainset-secrets-';

// One file per secret in a new folder of RUNNER_TEMP: the folder 0700, the
// files 0600, each holding exactly the value (no newline added). The post
// step removes the folder; the runner empties RUNNER_TEMP after the job too.
function exportToFiles({ env, commands }, secrets) {
  const runnerTemp = env.RUNNER_TEMP;
  if (!runnerTemp) {
    throw new ActionError(
      "RUNNER_TEMP isn't set: run this as a GitHub Actions step",
    );
  }

  const dir = join(runnerTemp, `${FOLDER_PREFIX}${randomUUID()}`);
  mkdirSync(dir, { mode: 0o700 });
  commands.saveState('dir', dir);
  for (const { name, value } of secrets) {
    const file = join(dir, name);
    writeFileSync(file, value, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    // NOTE: the mode given to writeFileSync is masked by the umask.
    chmodSync(file, 0o600);
  }

  commands.setOutput('dir', dir);
}

// After the job's steps (even failed ones): removes the folder `export:
// files` wrote, so the values don't outlive the job on a runner that is
// reused. The runner hands the main step's state back as STATE_<name>.
function removeFiles(env = process.env) {
  const dir = env.STATE_dir;
  // NOTE: only a folder this action made — never whatever a state says.
  if (dir && basename(dir).startsWith(FOLDER_PREFIX)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function run(job) {
  const { env, commands } = job;
  const inputs = readInputs(env);
  const { group, secrets } = await fetchGroup(job, inputs);

  if (inputs.exportTo === 'env') {
    exportToEnv(job, secrets);
  } else {
    exportToFiles(job, secrets);
  }

  const names = secrets.map(({ name }) => name);
  commands.setOutput('names', names.join(','));
  const label = [group?.name, group?.tier].every(isLabel)
    ? `${group.name} (${group.tier})`
    : inputs.group;
  commands.info(
    `Fetched ${names.length} secret${names.length === 1 ? '' : 's'} of ${label}` +
      (names.length > 0 ? `: ${names.join(', ')}` : ''),
  );
}

// The whole step. Resolves with the process's exit code: a failure is told
// to the runner, never thrown.
async function main({
  env = process.env,
  write = (text) => process.stdout.write(text),
  fetch = globalThis.fetch,
  sleep = setTimeout,
} = {}) {
  const commands = createWorkflowCommands({ env, write });
  try {
    await run({ env, commands, fetch, sleep });
    return 0;
  } catch (cause) {
    commands.error(
      cause instanceof ActionError
        ? cause.message
        : `Unexpected failure: ${cause?.message ?? cause}`,
    );
    return 1;
  }
}

export { main, removeFiles };
