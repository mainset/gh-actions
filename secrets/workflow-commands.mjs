// How an action talks to the runner (GitHub's "workflow commands"): masking
// on stdout, and environment variables, outputs and state through the files
// the runner names. Written out here instead of @actions/core: this action has
// no dependencies, so nothing but this repository's code runs beside the
// values it handles.
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';

// A command's data on stdout: `%`, CR and LF escaped, or a value could end
// the command and start another.
const escapeData = (value) =>
  value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

// The shortest line of a multi-line value that is masked on its own: a line
// of one or two characters (a lone `}`) carries nothing worth hiding, and
// masking it would blank that character everywhere in the log.
const MIN_MASKED_LINE = 3;

// What to mask for a value: the whole value, and each line of a multi-line
// one (the log is matched line by line, and a lone CR ends a line there too).
function masksOf(value) {
  if (value === '') {
    return [];
  }

  const lines = value.split(/\r\n|\r|\n/v);
  return lines.length > 1
    ? [value, ...lines.filter((line) => line.length >= MIN_MASKED_LINE)]
    : [value];
}

// `NAME<<delimiter` … `delimiter`, as the runner reads GITHUB_ENV,
// GITHUB_OUTPUT and GITHUB_STATE. The delimiter is random, so a value can't
// close it early and add a line of its own.
function keyValue(name, value) {
  const delimiter = `ghadelimiter_${randomUUID()}`;
  if (name.includes(delimiter) || value.includes(delimiter)) {
    throw new Error(`The value of ${name} contains the delimiter`);
  }

  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

// The runner's commands, for the job that `env` describes; `write` is its
// stdout.
function createWorkflowCommands({ env, write }) {
  const command = (name, data) => write(`::${name}::${escapeData(data)}\n`);

  // Appends to the file the runner gave in `variable` (GITHUB_ENV, …).
  const appendTo = (variable) => (name, value) => {
    const file = env[variable];
    if (!file) {
      throw new Error(
        `${variable} isn't set: run this as a GitHub Actions step`,
      );
    }

    appendFileSync(file, keyValue(name, value), { encoding: 'utf8' });
  };

  return {
    // Masks a value in everything the job logs from now on.
    mask: (value) =>
      masksOf(value).forEach((text) => command('add-mask', text)),
    error: (message) => command('error', message),
    warning: (message) => command('warning', message),
    info: (message) => write(`${message}\n`),
    setOutput: appendTo('GITHUB_OUTPUT'),
    // Markdown, on the run's own page. A runner may have none.
    summary(markdown) {
      if (env.GITHUB_STEP_SUMMARY) {
        appendFileSync(env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
      }
    },
    saveState: appendTo('GITHUB_STATE'),
    exportVariable: appendTo('GITHUB_ENV'),
  };
}

export { createWorkflowCommands, escapeData, keyValue, masksOf };
