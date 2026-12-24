// What the runner starts after the job's steps (action.yml → post): removes
// the files that `export: files` wrote.
import { removeFiles } from './action.mjs';

removeFiles();
