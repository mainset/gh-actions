// msHosting's API, asked with this job's OIDC token: GitHub's signed statement
// of which repository, ref and workflow is running. msHosting checks it against
// the app's CI settings.
//
// Nothing here prints a token or a password, and errors carry the API's code and
// message only.
import { ActionError } from './action-error.mjs';

const ATTEMPTS = 4;
const RETRY_DELAYS_MS = [2000, 5000, 10_000];
const REQUEST_TIMEOUT_MS = 30_000;
// The longest `Retry-After` that is waited for: a used-up limit asks for minutes.
const MAX_ASKED_WAIT_MS = 60_000;

// What is worth another try: nothing answered, something in between did, or the
// API said that it can't right now.
class TryAgainError extends ActionError {
  constructor(message, waitMs = 0) {
    super(message);
    this.waitMs = waitMs;
  }
}

// An answer that is no success, as what it means for the next try.
function failureOf({ status, headers }, message) {
  const askedMs = Number(headers.get('Retry-After')) * 1000 || 0;
  const isSoon = askedMs <= MAX_ASKED_WAIT_MS;
  const isWorthIt =
    status === 502 ||
    status === 503 ||
    status === 504 ||
    // Too many runs at this very moment.
    (status === 429 && isSoon);
  return isWorthIt
    ? new TryAgainError(message, isSoon ? askedMs : 0)
    : new ActionError(message);
}

// NOTE: the parser's own message quotes the text around the mistake, which can
// be a password that isn't masked yet: it's never passed on.
async function readJson(response, answer) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new TryAgainError(`${answer} isn't JSON`);
  }
}

async function reach(fetch, who, url, options) {
  try {
    return await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (cause) {
    throw new TryAgainError(`Couldn't reach ${who}: ${cause.message}`);
  }
}

// A fresh OIDC token for one audience.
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
  const response = await reach(fetch, 'GitHub', url, {
    headers: { Authorization: `bearer ${requestToken}` },
  });
  if (!response.ok) {
    throw failureOf(
      response,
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

async function refusal(response) {
  let code = `http_${response.status}`;
  let message = response.statusText;
  try {
    const { error } = await response.json();
    code = typeof error?.code === 'string' ? error.code : code;
    message = typeof error?.message === 'string' ? error.message : message;
  } catch {
    // Not JSON: the status says enough.
  }

  return failureOf(response, `msHosting refused: ${code} — ${message}`);
}

// One request, with this token.
async function send({ fetch }, url, { method = 'GET', token, body }) {
  const response = await reach(fetch, 'msHosting', url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'mainset-gh-actions-deploy',
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    throw await refusal(response);
  }

  return readJson(response, "msHosting's answer");
}

// Again after what may pass, never after a refusal.
async function withRetries({ commands, sleep }, run) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one attempt after another
      return await run();
    } catch (cause) {
      if (!(cause instanceof TryAgainError) || attempt >= ATTEMPTS) {
        throw cause;
      }

      commands.info(
        `Trying again (${attempt}/${ATTEMPTS - 1}): ${cause.message}`,
      );
      // eslint-disable-next-line no-await-in-loop -- backing off
      await sleep(Math.max(RETRY_DELAYS_MS[attempt - 1], cause.waitMs));
    }
  }
}

// Two audiences: a token that gets a password for the registry publishes no
// release, and the other way round.
const audiencesOf = (apiUrl) => ({
  registry: `${apiUrl}/hosting/registry`,
  releases: `${apiUrl}/hosting`,
});

const isText = (value, pattern) =>
  typeof value === 'string' && pattern.test(value);

// The registry's address and a password for the app's repository, for an hour.
// !IMPORTANT: what these say ends up in Docker's command line and settings: only
// what looks as it should.
async function requestCredentials(job, { appId, apiUrl }) {
  const answer = await withRetries(job, async () =>
    // NOTE: msHosting takes each token once: a new one for every attempt.
    send(job, `${apiUrl}/hosting/v1/registry/credentials`, {
      method: 'POST',
      token: await requestOidcToken(job, audiencesOf(apiUrl).registry),
      body: { app_id: appId },
    }),
  );
  if (typeof answer?.password === 'string') {
    job.commands.mask(answer.password);
  }

  const { registry, repository, username, password, platforms } = answer ?? {};
  const isWhole =
    isText(registry, /^[a-z0-9.\-]+(?::\d+)?$/v) &&
    isText(repository, /^[a-z0-9][a-z0-9\-]*$/v) &&
    isText(username, /^[a-z0-9_\-]+$/v) &&
    isText(password, /^[\w\-.]+$/v) &&
    Array.isArray(platforms) &&
    platforms.length > 0 &&
    platforms.every((platform) => isText(platform, /^linux\/[a-z0-9]+$/v));
  if (!isWhole) {
    throw new ActionError("msHosting's answer has no credentials");
  }

  return { registry, repository, username, password, platforms };
}

async function publishRelease(
  job,
  { appId, apiUrl, deployTo, isPreview },
  image,
) {
  // NOTE: an answer that got lost makes a second release of the same image, and
  // its deploy takes the first one's place: nothing else.
  const answer = await withRetries(job, async () =>
    send(job, `${apiUrl}/hosting/v1/releases`, {
      method: 'POST',
      token: await requestOidcToken(job, audiencesOf(apiUrl).releases),
      body: {
        app_id: appId,
        image,
        ...(deployTo && { deploy_to: deployTo }),
        ...(isPreview && { preview: true }),
      },
    }),
  );
  const id = /^[a-z0-9_]+$/v;
  const releaseId = answer?.release?.id;
  const { deploy_id: deployId = null, deploy_skipped: skipped = null } =
    answer ?? {};
  if (!isText(releaseId, id) || (deployId !== null && !isText(deployId, id))) {
    throw new ActionError("msHosting's answer has no release");
  }

  return { releaseId, deployId, skipped };
}

// The pull request is closed: its preview goes. False: there is none.
async function endPreview(job, { appId, apiUrl }, number) {
  const { ended } = await withRetries(job, async () =>
    send(job, `${apiUrl}/hosting/v1/releases/previews/end`, {
      method: 'POST',
      token: await requestOidcToken(job, audiencesOf(apiUrl).releases),
      body: { app_id: appId, pull_request: number },
    }),
  );
  return ended === true;
}

async function readDeploy(job, { apiUrl }, deployId, token) {
  const { deploy } = await send(
    job,
    `${apiUrl}/hosting/v1/releases/deploys/${deployId}`,
    { token },
  );
  return deploy ?? {};
}

const requestReleaseToken = (job, { apiUrl }) =>
  requestOidcToken(job, audiencesOf(apiUrl).releases);

export {
  endPreview,
  publishRelease,
  readDeploy,
  requestCredentials,
  requestReleaseToken,
  TryAgainError,
};
