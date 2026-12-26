// The Procfile: how an app is started, in a line of its own. Heroku's format, which other
// hosts read too.
import { join } from 'node:path';

import { ActionError } from './action-error.mjs';
import {
  NEEDS_SETTINGS_PATTERN,
  readText,
  startsProgram,
} from './plan-files.mjs';

const readLines = (context) =>
  [
    ...(readText(join(context, 'Procfile')) ?? '').matchAll(
      /^(?<name>[\w\-]+):[ \t]*(?<command>\S.*)$/gmv,
    ),
  ].map(({ groups }) => groups);

// The line that starts the app: `web`; without one, the only line there is: a worker's, or
// a timer's. (`release` starts nothing: it runs before each new version.)
function startingLine(lines) {
  const starting = lines.filter(({ name }) => name !== 'release');
  const line =
    lines.find(({ name }) => name === 'web') ??
    (starting.length === 1 ? starting[0] : undefined);
  if (!line && starting.length > 1) {
    throw new ActionError(
      `The Procfile has ${starting.map(({ name }) => name).join(', ')}, and nothing says which of them this app is. Name that one web: a worker’s or a timer’s too. The others can be apps of their own with the same image, each with its command in its settings in the console`,
    );
  }

  return line;
}

const othersWarning = (used, others) =>
  `Of the Procfile only ${used} is run, and not ${others.join(', ')}. What has to run before each new version, such as migrations, is the release command in the app’s settings in the console. What has to run beside it is an app of its own there: a worker, with its command in its settings`;

// How the app is started: the Procfile's line, else what its language starts by itself
// (`usual`). `notAtRun`: tools that are there while it's built only, and `inPlace` what to
// write without them. `example`: a line for who has neither.
function startCommandOf(
  context,
  { usual = null, example, notAtRun = [], inPlace },
) {
  const lines = readLines(context);
  const line = startingLine(lines);
  if (!line && usual) {
    return { command: usual, warnings: [] };
  }

  if (!line) {
    throw new ActionError(
      `Nothing says how to start the app: commit a file named Procfile in ${context} with a line like this one, or add a Dockerfile. web: ${example}`,
    );
  }

  const { name: used } = line;
  const command = line.command.trim();
  if (NEEDS_SETTINGS_PATTERN.test(command)) {
    throw new ActionError(
      `The Procfile’s ${used} line needs a .env file (--env-file), and none is ever in the image. Leave it out, and set the app’s variables in the console`,
    );
  }

  const tool = notAtRun.length > 0 && startsProgram(command, notAtRun);
  if (tool) {
    throw new ActionError(
      `The Procfile’s ${used} line starts ${tool}, which isn’t there when the app runs. ${inPlace(used)}`,
    );
  }

  const others = lines.map(({ name }) => name).filter((name) => name !== used);
  return {
    command,
    warnings: others.length > 0 ? [othersWarning(used, others)] : [],
  };
}

export { startCommandOf };
