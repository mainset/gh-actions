// A .NET app without a Dockerfile: one project, published, on the runtime it's written for.
import { readdirSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { isFolder, planApp, readText } from './plan-files.mjs';
import { planPages } from './plan-node.mjs';
import { listPaths } from './private-files.mjs';
import { startCommandOf } from './procfile.mjs';

const REGISTRY = 'mcr.microsoft.com/dotnet';
const PROJECT_PATTERN = /\.(?:cs|fs|vb)proj$/v;

const isSolution = (name) => /\.slnx?$/v.test(name);
const projectsIn = (context, folder) =>
  readdirSync(join(context, folder))
    .filter((name) => PROJECT_PATTERN.test(name))
    .map((name) => join(folder, name));

// The folder's own project, or those of its solution: one or two folders below.
function findProjects(context) {
  const own = projectsIn(context, '.');
  if (own.length > 0 || !readdirSync(context).some(isSolution)) {
    return own;
  }

  const foldersIn = (folder) =>
    readdirSync(join(context, folder))
      .filter((name) => !name.startsWith('.') && name !== 'node_modules')
      .map((name) => join(folder, name))
      .filter((path) => isFolder(join(context, path)));
  const folders = foldersIn('.');
  return [...folders, ...folders.flatMap(foldersIn)].flatMap((folder) =>
    projectsIn(context, folder),
  );
}

const isDotnetApp = (context) =>
  readdirSync(context).some(
    (name) => PROJECT_PATTERN.test(name) || isSolution(name),
  );

const isWeb = (text) => /Sdk="Microsoft\.NET\.Sdk\.Web"/v.test(text);
const isWorker = (text) =>
  /Sdk="Microsoft\.NET\.Sdk\.Worker"|<OutputType>\s*Exe\s*</iv.test(text);

// The project that starts: the one for the web, else the one that is a program.
function projectOf(context) {
  const projects = findProjects(context).map((path) => ({
    path,
    text: readText(join(context, path)),
  }));
  const [found, ...others] =
    [isWeb, isWorker]
      .map((starts) => projects.filter(({ text }) => starts(text)))
      .find((some) => some.length > 0) ?? [];
  if (!found) {
    throw new ActionError(
      `No program to build: no project in ${context} is a web app (Microsoft.NET.Sdk.Web) or a program (OutputType Exe). Add a Dockerfile, or say with context where the project is`,
    );
  }

  if (others.length > 0) {
    throw new ActionError(
      `Several projects start something, and nothing says which one is the app: ${listPaths([found, ...others].map(({ path }) => path))}. Say with context in which folder it is, or add a Dockerfile`,
    );
  }

  return found;
}

function versionOf(context, text) {
  const { version } =
    [text, readText(join(context, 'Directory.Build.props')) ?? '']
      .map((from) =>
        /<TargetFrameworks?>\s*net(?<version>\d+\.\d+)/v.exec(from),
      )
      .find(Boolean)?.groups ?? {};
  if (!version) {
    throw new ActionError(
      'The project doesn’t say which .NET it’s for (TargetFramework, net10.0 for example), or it’s for one that runs on Windows only',
    );
  }

  return version;
}

function planDotnetApp({ context, buildArgs }, dir) {
  const { path, text } = projectOf(context);
  const version = versionOf(context, text);
  const name =
    /<AssemblyName>\s*(?<name>[^<$]+?)\s*</v.exec(text)?.groups.name ??
    basename(path, extname(path));
  const { command, warnings } = startCommandOf(context, {
    // NOTE: whatever address the app's own settings have.
    usual: `ASPNETCORE_URLS="http://+:$PORT" exec dotnet '${name.replaceAll("'", String.raw`'\''`)}.dll'`,
    example: `dotnet ${name}.dll`,
  });
  const pages = planPages(context);
  return planApp({ context, buildArgs }, dir, {
    from: `${REGISTRY}/sdk:${version}`,
    setup: [
      'ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1',
      ...pages.setup,
    ],
    steps: [
      ...pages.steps,
      JSON.stringify([
        'dotnet',
        'publish',
        path,
        '--configuration',
        'Release',
        '--output',
        '/out',
        '-p:UseAppHost=false',
      ]),
      // NOTE: settings that a project publishes with its files.
      "find /out -name '.env*' -prune -exec rm -rf {} +",
    ],
    run: [
      `FROM ${REGISTRY}/aspnet:${version}`,
      // NOTE: a visitor came by https, and only the proxy that says so reaches it.
      'ENV HOME=/tmp DOTNET_EnableDiagnostics=0 ASPNETCORE_FORWARDEDHEADERS_ENABLED=true',
      'WORKDIR /app',
      'COPY --from=build --chown=app:app /out ./',
      'USER app',
      `CMD ${JSON.stringify(['bash', '-c', command])}`,
    ],
    warnings: [...warnings, ...pages.warnings],
  });
}

export { isDotnetApp, planDotnetApp };
