// The pull request a job runs for, as GitHub describes it to the runner: what the step
// is to do. Whose preview it is, msHosting reads in the job's token, never here.
import { readFileSync } from 'node:fs';

import { ActionError } from './action-error.mjs';

function readEvent(env) {
  try {
    return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  } catch {
    throw new ActionError(
      "Couldn't read what this job runs for (GITHUB_EVENT_PATH): run this as a GitHub Actions step",
    );
  }
}

// Why its job can't deploy, though nobody did anything wrong. Null: it can.
// !SECURITY: a fork's code is a stranger's, and a preview has the variables and secrets of
// the environment it's a copy of. GitHub gives such a job no token, unless a private
// repository is set to; then this is what keeps it out.
function reasonToSkip(env, { repository, pull_request: pullRequest }) {
  const from = pullRequest.head?.repo?.id;
  // NOTE: none: the fork is gone.
  if (from === undefined || from !== repository?.id) {
    return 'it comes from a fork. Previews are for this repository’s own branches';
  }

  return env.GITHUB_ACTOR === 'dependabot[bot]' &&
    !env.ACTIONS_ID_TOKEN_REQUEST_URL
    ? 'GitHub gives Dependabot’s jobs no token to deploy with'
    : null;
}

function readPullRequest(env) {
  if (env.GITHUB_EVENT_NAME !== 'pull_request') {
    throw new ActionError(
      `preview is for jobs that run on pull_request, and this one runs on ${env.GITHUB_EVENT_NAME || 'something else'}: leave it out, or say deploy-to`,
    );
  }

  const event = readEvent(env);
  if (!Number.isSafeInteger(event?.number) || !event.pull_request) {
    throw new ActionError("GitHub's description of the pull request has none");
  }

  return {
    number: event.number,
    isClosed: event.action === 'closed',
    skipped: reasonToSkip(env, event),
  };
}

export { readPullRequest };
