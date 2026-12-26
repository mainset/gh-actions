// What is built: the repository's own Dockerfile, an app without one, or a static
// site that is built already. A plan is a folder and a Dockerfile for
// `docker buildx build`; the last two are written here.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import { isDenoApp, planDenoApp, startsWithDeno } from './plan-deno.mjs';
import { isDotnetApp, planDotnetApp } from './plan-dotnet.mjs';
import { isElixirApp, planElixirApp } from './plan-elixir.mjs';
import { isFolder, readText } from './plan-files.mjs';
import { isGoApp, planGoApp } from './plan-go.mjs';
import { isJavaApp, planJavaApp } from './plan-java.mjs';
import { planNodeApp, startScriptOf } from './plan-node.mjs';
import { isPhpApp, planPhpApp } from './plan-php.mjs';
import { isPythonApp, planPythonApp } from './plan-python.mjs';
import {
  RAILS_DOCKERFILE_WARNING,
  isRailsOwnDockerfile,
  isRubyApp,
  planRubyApp,
} from './plan-ruby.mjs';
import { isRustApp, planRustApp } from './plan-rust.mjs';
import { planSite } from './plan-site.mjs';

// In this order: a requirements.txt is often only for an app's docs or tools.
const OTHER_LANGUAGES = [
  { isThere: isGoApp, plan: planGoApp },
  { isThere: isRustApp, plan: planRustApp },
  { isThere: isJavaApp, plan: planJavaApp },
  { isThere: isDotnetApp, plan: planDotnetApp },
  { isThere: isRubyApp, plan: planRubyApp },
  { isThere: isElixirApp, plan: planElixirApp },
  { isThere: isPhpApp, plan: planPhpApp },
  { isThere: isPythonApp, plan: planPythonApp },
  // Nothing says how it starts, and its plan says what to add.
  { isThere: isDenoApp, plan: planDenoApp },
];

// NOTE: a package.json beside another language's files is often only for the pages'
// styles and scripts: without a start script it isn't the app, and the other language's
// plan builds them (planPages() in plan-node.mjs).
function planAppWithoutDockerfile(inputs, dir) {
  const { context } = inputs;
  if (startsWithDeno(context)) {
    return planDenoApp(inputs, dir);
  }

  const other = OTHER_LANGUAGES.find(({ isThere }) => isThere(context));
  if (other && startScriptOf(context) === null) {
    return other.plan(inputs, dir);
  }

  if (!existsSync(join(context, 'package.json'))) {
    throw new ActionError(
      readdirSync(context).length === 0
        ? `Nothing is in ${context}: get your code in a step before this one, with actions/checkout`
        : `Nothing in ${context} says how to build it: no Dockerfile, package.json (Node.js, Bun), deno.json (Deno), requirements.txt, uv.lock or poetry.lock (Python), go.mod (Go), Gemfile (Ruby), composer.json or index.php (PHP), pom.xml or build.gradle (Java), Cargo.toml (Rust), mix.exs (Elixir), or a project of .NET’s. Add one, or say where they are with context. For a site that is only files, give its folder as site-dir`,
    );
  }

  return planNodeApp(inputs, dir);
}

// `platforms` null: what msHosting's servers run. `leftOut`: files of the folder's
// that aren't in the image, for whoever looks for them there. `warnings`: what else
// isn't as somebody may think.
function planBuild({ context, dockerfile, buildArgs, siteDir }, dir) {
  if (siteDir) {
    return planSite(siteDir, dir);
  }

  if (!isFolder(context)) {
    throw new ActionError(
      `context isn't a folder: ${context}. Its path starts at the repository's root`,
    );
  }

  const own = dockerfile ?? join(context, 'Dockerfile');
  // NOTE: one that is named is wanted, whatever is in it.
  const isOfRails =
    !dockerfile &&
    isRubyApp(context) &&
    isRailsOwnDockerfile(readText(own) ?? '');
  if (existsSync(own) && !isOfRails) {
    return {
      context,
      dockerfile: own,
      platforms: null,
      leftOut: [],
      warnings: [],
    };
  }

  if (dockerfile) {
    throw new ActionError(
      `dockerfile isn't there: ${dockerfile}. Its path starts at the repository's root`,
    );
  }

  const plan = planAppWithoutDockerfile({ context, buildArgs }, dir);
  return isOfRails
    ? { ...plan, warnings: [RAILS_DOCKERFILE_WARNING, ...plan.warnings] }
    : plan;
}

export { planBuild };
