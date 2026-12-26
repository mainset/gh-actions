// What the workflow asks for (action.yml → inputs), checked before anything is
// built or asked for.
import { resolve } from 'node:path';

import { ActionError } from './action-error.mjs';

const APP_ID_PATTERN = /^hap_[a-z0-9]{8,64}$/v;
const PLATFORM_PATTERN = /^linux\/(?:amd64|arm64)$/v;
const BUILD_ARG_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/v;
// Any name its workspace gave an environment. Whether the app has it, msHosting
// says.
const ENVIRONMENT_PATTERN = /^[a-z0-9](?:[a-z0-9\-]{0,18}[a-z0-9])?$/v;

function readApiUrl(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ActionError('api-url must be a URL');
  }

  // NOTE: http only for a local test server — a token never goes over plain http
  // to anywhere else.
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal)) {
    throw new ActionError('api-url must be https');
  }

  return text.replace(/\/+$/v, '');
}

const listOf = (text, separator) =>
  text
    .split(separator)
    .map((part) => part.trim())
    .filter(Boolean);

function readBuildArgs(text) {
  const args = listOf(text, /\r?\n/v);
  // NOTE: without a value, Docker would take the runner's own variable of that
  // name.
  // !IMPORTANT: says which line, never what is in it.
  const wrong = args.findIndex((arg) => !BUILD_ARG_PATTERN.test(arg));
  if (wrong !== -1) {
    throw new ActionError(
      `build-args must be a NAME=value on each line: line ${wrong + 1} isn't`,
    );
  }

  return args;
}

function readInputs(env) {
  const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
  const appId = input('app-id');
  if (!APP_ID_PATTERN.test(appId)) {
    throw new ActionError(
      "app-id must be an app's id (hap_…), as the console shows it",
    );
  }

  const deployTo = input('deploy-to');
  if (deployTo && !ENVIRONMENT_PATTERN.test(deployTo)) {
    throw new ActionError(
      "deploy-to must be one of the app's environments, as the console names it",
    );
  }

  // NOTE: said wrong, it would build and deploy nothing, or fail at the end.
  const preview = input('preview');
  if (!['', 'true', 'false'].includes(preview)) {
    throw new ActionError('preview must be true or false');
  }

  const isPreview = preview === 'true';
  if (isPreview && deployTo) {
    throw new ActionError(
      'A pull request’s preview is an environment of its own: leave out deploy-to, or preview',
    );
  }

  const platforms = listOf(input('platforms'), ',');
  if (!platforms.every((platform) => PLATFORM_PATTERN.test(platform))) {
    throw new ActionError(
      'platforms must be linux/arm64, linux/amd64, or both with a comma',
    );
  }

  const given = ['context', 'dockerfile', 'build-args'].filter(input);
  if (input('site-dir') && given.length > 0) {
    throw new ActionError(
      `site-dir is deployed as it is: leave out ${given.join(', ')}`,
    );
  }

  const root = env.GITHUB_WORKSPACE || process.cwd();
  const pathOf = (name) => (input(name) ? resolve(root, input(name)) : null);
  return {
    appId,
    apiUrl: readApiUrl(input('api-url') || 'https://api.mainset.io'),
    deployTo: deployTo || null,
    isPreview,
    platforms,
    context: pathOf('context') ?? root,
    dockerfile: pathOf('dockerfile'),
    buildArgs: readBuildArgs(input('build-args')),
    siteDir: pathOf('site-dir'),
  };
}

export { readInputs };
