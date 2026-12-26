// mainset/gh-actions/deploy — builds an app's image in a GitHub Actions job,
// pushes it to msHosting's registry, and has it deployed. Nothing is stored in
// GitHub: the job's OIDC token gets a password for this one app's images, for an
// hour, and publishes the release
// (services/ms-hosting/docs/images-and-deploys.md in mainset's api repo).
//
// index.mjs and post.mjs run it. Importing it does nothing, so its tests can.
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';

import { createWorkflowCommands } from '../secrets/workflow-commands.mjs';
import { ActionError } from './action-error.mjs';
import {
  TryAgainError,
  endPreview,
  publishRelease,
  readDeploy,
  requestCredentials,
  requestReleaseToken,
} from './api.mjs';
import { planBuild } from './build-plan.mjs';
import {
  buildAndPush,
  dockerEnvironment,
  execCommand,
  nativePlatform,
  removeBuilder,
  writeDockerConfig,
} from './docker.mjs';
import { readInputs } from './inputs.mjs';
import { listPaths } from './private-files.mjs';
import { readPullRequest } from './pull-request.mjs';

const FOLDER_PREFIX = 'mainset-deploy-';

const POLL_MS = 5000;
const WAIT_MS = 15 * 60_000;
// GitHub's tokens are good for five minutes.
const TOKEN_MS = 4 * 60_000;
// Answers that may get lost in a row before the wait is given up.
const MAX_LOST = 12;

// A folder of this step's own, gone after the job.
function makeFolder({ env, commands }) {
  if (!env.RUNNER_TEMP) {
    throw new ActionError(
      "RUNNER_TEMP isn't set: run this as a GitHub Actions step",
    );
  }

  const dir = join(env.RUNNER_TEMP, `${FOLDER_PREFIX}${randomUUID()}`);
  mkdirSync(dir, { mode: 0o700 });
  commands.saveState('dir', dir);
  return dir;
}

// What the image is for: what the workflow says; what a site is for, any; or
// what msHosting's servers run. Where they run both, the runner's own is enough,
// and the fastest to build.
function choosePlatforms(inputs, plan, servers) {
  if (inputs.platforms.length > 0) {
    return inputs.platforms;
  }

  if (plan.platforms) {
    return plan.platforms;
  }

  return servers.includes(nativePlatform()) ? [nativePlatform()] : servers;
}

const wordsOf = (cause) =>
  cause instanceof ActionError
    ? cause.message
    : `Unexpected failure: ${cause?.message ?? cause}`;

// What to build, and where to push it.
// NOTE: msHosting is asked even if the code isn't ready: a run it refuses is how
// the console learns which repository to connect. Whatever is wrong is told at once.
async function prepare(job, inputs, dir) {
  const [asked, planned] = await Promise.allSettled([
    requestCredentials(job, inputs),
    (async () => planBuild(inputs, dir))(),
  ]);
  if (asked.status === 'rejected') {
    if (planned.status === 'rejected') {
      job.commands.error(wordsOf(planned.reason));
    }

    throw asked.reason;
  }

  if (planned.status === 'rejected') {
    throw planned.reason;
  }

  return { credentials: asked.value, plan: planned.value };
}

async function buildImage(job, inputs) {
  const dir = makeFolder(job);
  const { credentials, plan } = await prepare(job, inputs, dir);
  if (plan.leftOut.length > 0) {
    job.commands.info(
      `Left out of the image: ${listPaths(plan.leftOut)}. The build can use them, the running app can't: set its variables in the console`,
    );
  }

  for (const warning of plan.warnings) {
    job.commands.warning(warning);
  }

  const { env } = job;
  const name = `${credentials.registry}/${credentials.repository}`;
  const runId = /^\d+$/v.test(env.GITHUB_RUN_ID ?? '')
    ? env.GITHUB_RUN_ID
    : '0';
  const attempt = /^\d+$/v.test(env.GITHUB_RUN_ATTEMPT ?? '')
    ? env.GITHUB_RUN_ATTEMPT
    : '1';
  const digest = await buildAndPush(job, {
    dir,
    dockerEnv: dockerEnvironment(env, writeDockerConfig(job, dir, credentials)),
    plan,
    // NOTE: for people and for cleaning up: the digest decides what runs.
    image: `${name}:run-${runId}-${attempt}`,
    platforms: choosePlatforms(inputs, plan, credentials.platforms),
    buildArgs: inputs.buildArgs,
  });
  return `${name}@${digest}`;
}

// How the deploy goes, as often as it's asked. Null: the answer got lost, which
// isn't the deploy's end.
function deployReader(job, inputs, deployId) {
  let token = null;
  return {
    async read() {
      try {
        token ??= await requestReleaseToken(job, inputs);
        return await readDeploy(job, inputs, deployId, token);
      } catch (cause) {
        token = null;
        if (cause instanceof TryAgainError) {
          return null;
        }

        throw cause;
      }
    },
    renewToken() {
      token = null;
    },
  };
}

const isOver = (deploy) => !['queued', 'running'].includes(deploy.status);

const progressOf = (deploy) =>
  deploy.waiting_for === 'room'
    ? 'No server has room for it right now: it starts by itself when one has'
    : `Deploying: ${deploy.status}`;

// Asks until the deploy is over.
async function waitForDeploy(job, inputs, deployId) {
  const { commands, sleep } = job;
  const reader = deployReader(job, inputs, deployId);
  let lost = 0;
  let said = null;
  for (let waited = 0; waited < WAIT_MS && lost < MAX_LOST; waited += POLL_MS) {
    if (waited % TOKEN_MS === 0) {
      reader.renewToken();
    }

    // eslint-disable-next-line no-await-in-loop -- one after another
    const deploy = await reader.read();
    if (deploy && isOver(deploy)) {
      return deploy;
    }

    lost = deploy ? 0 : lost + 1;
    const progress = deploy ? progressOf(deploy) : said;
    if (progress !== said) {
      commands.info(progress);
      said = progress;
    }

    // eslint-disable-next-line no-await-in-loop -- as above
    await sleep(POLL_MS);
  }

  throw new ActionError(
    'The deploy isn’t over, and this step doesn’t wait any longer. It goes on: the console shows how',
  );
}

const SKIPPED = {
  auto_deploy_off:
    'it doesn’t follow CI (auto-deploy is off). Deploy the release in the console',
  stopped: 'it’s stopped. Start it in the console',
  // Of a preview.
  previews_off:
    'this app has no previews. Turn them on in the console, in the app’s Previews',
  pull_request_closed: 'it was closed meanwhile',
  newer_run: 'a newer run has deployed what came after',
  preview_limit_reached:
    'as many previews are there as this app may have. Close a pull request, end one in the console, or allow more there',
};

// The environment's address, if it has one of its own.
const addressOf = ({ url }) =>
  typeof url === 'string' && URL.canParse(url) && url.startsWith('https://')
    ? url
    : null;

// `place`: where it goes, in words. None: it's only published.
async function deployRelease(job, inputs, { release, place }) {
  const { commands } = job;
  if (!place) {
    commands.info(`Published ${release.releaseId}`);
    return;
  }

  if (!release.deployId) {
    commands.warning(
      `Published ${release.releaseId}, and not deployed to ${place}: ${SKIPPED[release.skipped] ?? 'msHosting skipped it'}`,
    );
    return;
  }

  commands.setOutput('deploy-id', release.deployId);
  const deploy = await waitForDeploy(job, inputs, release.deployId);
  const url = addressOf(deploy);
  if (url) {
    commands.setOutput('url', url);
  }

  if (deploy.status === 'superseded') {
    commands.warning(`A newer deploy to ${place} took this one’s place`);
    return;
  }

  if (deploy.status !== 'succeeded') {
    throw new ActionError(
      `The deploy to ${place} failed: ${deploy.error ?? 'the console’s log says why'}. What was live before still is`,
    );
  }

  const where = url ? `: ${url}` : '';
  commands.info(`Deployed ${release.releaseId} to ${place}${where}`);
  commands.summary(`Deployed to **${place}**${where}`);
}

async function release(job, inputs, place) {
  const { commands } = job;
  const image = await buildImage(job, inputs);
  commands.setOutput('image', image);
  const published = await publishRelease(job, inputs, image);
  commands.setOutput('release-id', published.releaseId);
  await deployRelease(job, inputs, { release: published, place });
}

// A pull request's own copy of the app: deployed as it's opened and pushed to, gone as
// it's closed.
async function preview(job, inputs) {
  const { commands } = job;
  const { number, isClosed, skipped } = readPullRequest(job.env);
  const place = `the preview of #${number}`;
  if (skipped) {
    commands.info(`Not deployed to ${place}: ${skipped}`);
    return;
  }

  if (!isClosed) {
    await release(job, inputs, place);
    return;
  }

  commands.info(
    (await endPreview(job, inputs, number))
      ? `#${number} is closed: its preview is gone`
      : `#${number} is closed. There is no preview of it`,
  );
}

async function run(job) {
  const inputs = readInputs(job.env);
  await (inputs.isPreview
    ? preview(job, inputs)
    : release(job, inputs, inputs.deployTo));
}

// The whole step. Resolves with the process's exit code: a failure is told
// to the runner, never thrown.
async function main({
  env = process.env,
  write = (text) => process.stdout.write(text),
  fetch = globalThis.fetch,
  sleep = setTimeout,
  exec = execCommand,
} = {}) {
  const commands = createWorkflowCommands({ env, write });
  try {
    await run({ env, commands, fetch, sleep, exec });
    return 0;
  } catch (cause) {
    commands.error(wordsOf(cause));
    return 1;
  }
}

// After the job's steps (even failed ones): the registry's password goes, and the
// builder. The runner hands the main step's state back as STATE_<name>.
async function cleanUp({ env = process.env, exec } = {}) {
  const { STATE_dir: dir, STATE_builder: builder } = env;
  // NOTE: only a folder this action made — never whatever a state says.
  if (dir && basename(dir).startsWith(FOLDER_PREFIX)) {
    rmSync(dir, { recursive: true, force: true });
  }

  await removeBuilder({ env, exec }, builder);
}

export { cleanUp, main };
