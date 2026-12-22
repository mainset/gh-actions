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

const command = (name, data) => {
  process.stdout.write(`::${name}::${escapeData(data)}\n`);
};

// The shortest line of a multi-line value that is masked on its own: a line
// of one or two characters (a lone `}`) carries nothing worth hiding, and
// masking it would blank that character everywhere in the log.
const MIN_MASKED_LINE = 3;

// Masks a value in everything the job logs from now on: the whole value, and
// each line of a multi-line one (the log is matched line by line).
function mask(value) {
  if (value === '') {
    return;
  }

  command('add-mask', value);
  const lines = value.split(/\r?\n/v);
  if (lines.length > 1) {
    for (const line of lines) {
      if (line.length >= MIN_MASKED_LINE) {
        command('add-mask', line);
      }
    }
  }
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

// Appends to the file the runner gave in `variable` (GITHUB_ENV, …).
function appendTo(variable, name, value) {
  const file = process.env[variable];
  if (!file) {
    throw new Error(`${variable} isn't set: run this as a GitHub Actions step`);
  }

  appendFileSync(file, keyValue(name, value), { encoding: 'utf8' });
}

const setOutput = (name, value) => appendTo('GITHUB_OUTPUT', name, value);
const saveState = (name, value) => appendTo('GITHUB_STATE', name, value);
const exportVariable = (name, value) => appendTo('GITHUB_ENV', name, value);

const error = (message) => command('error', message);
const info = (message) => process.stdout.write(`${message}\n`);

export {
  error,
  escapeData,
  exportVariable,
  info,
  keyValue,
  mask,
  saveState,
  setOutput,
};
