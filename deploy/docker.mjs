// The runner's Docker, with settings of its own for this action: the registry's
// password is in a file that nothing but this step reads, and is gone after the
// job.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';

// What builds the image, where the job has no builder of its own (docker/setup-
// buildx-action). Docker's default one can't push what our servers need to know
// an image's processors by.
// NOTE: its image emulates the processors the runner doesn't have.
const BUILDKIT_IMAGE =
  'moby/buildkit:v0.35.2@sha256:806a47f64ca083ba5729962932a9a5221cce2caf09948e20e671161835091f0c';
const BUILDER_PREFIX = 'mainset-deploy-';

const dockerFolder = (env) =>
  env.DOCKER_CONFIG || join(env.HOME || homedir(), '.docker');

// Docker's environment: these settings, and the job's own builders.
// !IMPORTANT: without what gets an OIDC token: a build has no use for it.
const dockerEnvironment = (env, configDir) => ({
  ...Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !name.startsWith('ACTIONS_ID_TOKEN_REQUEST_'),
    ),
  ),
  DOCKER_CONFIG: configDir,
  BUILDX_CONFIG: env.BUILDX_CONFIG || join(dockerFolder(env), 'buildx'),
});

function readDockerConfig(folder) {
  const file = join(folder, 'config.json');
  if (!existsSync(file)) {
    return {};
  }

  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    // NOTE: the parser's message may quote a password.
    throw new ActionError(`Docker's settings aren't JSON: ${file}`);
  }
}

// The job's own settings (a login to where its base images are), and this
// registry's password beside them. Resolves with their folder.
function writeDockerConfig({ env, commands }, dir, credentials) {
  const { registry, username, password } = credentials;
  const auth = Buffer.from(`${username}:${password}`).toString('base64');
  commands.mask(auth);

  const original = dockerFolder(env);
  const config = readDockerConfig(original);
  const configDir = join(dir, 'docker');
  mkdirSync(configDir, { mode: 0o700 });
  writeFileSync(
    join(configDir, 'config.json'),
    JSON.stringify({
      ...config,
      auths: { ...config.auths, [registry]: { auth } },
      // None: this file, whatever keeps the others.
      credHelpers: { ...config.credHelpers, [registry]: '' },
      cliPluginsExtraDirs: [
        ...(config.cliPluginsExtraDirs ?? []),
        join(original, 'cli-plugins'),
      ],
    }),
    { mode: 0o600, flag: 'wx' },
  );
  const contexts = join(original, 'contexts');
  if (existsSync(contexts)) {
    symlinkSync(contexts, join(configDir, 'contexts'));
  }

  return configDir;
}

// Runs a command: its exit code, and what it said if `isQuiet` (else that goes
// to the job's log).
function execCommand(command, args, { env, isQuiet = false }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', isQuiet ? 'pipe' : 'inherit', 'inherit'],
    });
    let output = '';
    child.stdout?.setEncoding('utf8').on('data', (text) => {
      output += text;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
  });
}

async function docker({ exec }, args, options) {
  try {
    return await exec('docker', args, options);
  } catch (cause) {
    throw new ActionError(`Docker can't be run here: ${cause.message}`);
  }
}

// The job's builder, if it made one; else a new one, whose name is kept for
// `post`.
async function chooseBuilder(job, dockerEnv) {
  const { commands } = job;
  const { code, output } = await docker(job, ['buildx', 'inspect'], {
    env: dockerEnv,
    isQuiet: true,
  });
  if (code !== 0) {
    throw new ActionError(
      'This runner has no Docker with buildx: use one of GitHub’s Linux runners, ubuntu-24.04 or ubuntu-24.04-arm',
    );
  }

  const driver = /^Driver:\s+(?<driver>\S+)/mv.exec(output)?.groups.driver;
  if (driver && driver !== 'docker') {
    return null;
  }

  const name = `${BUILDER_PREFIX}${randomUUID()}`;
  commands.saveState('builder', name);
  const created = await docker(
    job,
    [
      'buildx',
      'create',
      '--name',
      name,
      '--driver',
      'docker-container',
      '--driver-opt',
      `image=${BUILDKIT_IMAGE}`,
    ],
    { env: dockerEnv, isQuiet: true },
  );
  if (created.code !== 0) {
    throw new ActionError('Docker couldn’t make a builder: it says why above');
  }

  return name;
}

const nativePlatform = () =>
  process.arch === 'x64' ? 'linux/amd64' : `linux/${process.arch}`;

// Builds the image and pushes it. Resolves with its digest.
async function buildAndPush(
  job,
  { dir, dockerEnv, plan, image, platforms, buildArgs },
) {
  const { commands } = job;
  const builder = await chooseBuilder(job, dockerEnv);
  const metadataFile = join(dir, 'metadata.json');
  commands.info(`Building ${image} for ${platforms.join(', ')}`);
  const emulated = platforms.filter(
    (platform) => platform !== nativePlatform(),
  );
  const isSlow = emulated.length > 0 && !plan.platforms;
  if (isSlow) {
    commands.info(
      `This runner emulates ${emulated.join(', ')}, which is slow: on ${emulated.includes('linux/arm64') ? 'ubuntu-24.04-arm' : 'ubuntu-24.04'} it's fast`,
    );
  }

  const { code } = await docker(
    job,
    [
      'buildx',
      'build',
      ...(builder ? ['--builder', builder] : []),
      '--push',
      '--progress',
      'plain',
      '--platform',
      platforms.join(','),
      '--tag',
      image,
      // What makes it say its processors, also when it's for one. NOTE: `min`
      // has none of the build's arguments.
      '--provenance',
      'mode=min',
      '--metadata-file',
      metadataFile,
      ...buildArgs.flatMap((arg) => ['--build-arg', arg]),
      '--file',
      plan.dockerfile,
      plan.context,
    ],
    { env: dockerEnv },
  );
  if (code !== 0) {
    throw new ActionError(
      `The image couldn't be built and pushed (exit code ${code}): Docker says why above`,
    );
  }

  const digest = JSON.parse(readFileSync(metadataFile, 'utf8'))[
    'containerimage.digest'
  ];
  if (!/^sha256:[a-f0-9]{64}$/v.test(digest)) {
    throw new ActionError('Docker didn’t say which image it pushed');
  }

  return digest;
}

// A builder that this action made, and no other.
async function removeBuilder({ env, exec = execCommand }, name) {
  if (name?.startsWith(BUILDER_PREFIX)) {
    await exec('docker', ['buildx', 'rm', '--force', name], {
      env: dockerEnvironment(env, dockerFolder(env)),
      isQuiet: true,
    });
  }
}

export {
  buildAndPush,
  dockerEnvironment,
  execCommand,
  nativePlatform,
  removeBuilder,
  writeDockerConfig,
};
