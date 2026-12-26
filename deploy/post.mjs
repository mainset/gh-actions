// What the runner starts after the job's steps (action.yml → post): removes
// the registry's password and the builder.
import { cleanUp } from './action.mjs';

await cleanUp();
