// After the job's steps (even failed ones): removes the folder `export:
// files` wrote, so the values don't outlive the job on a runner that is
// reused. The runner hands the main step's state back as STATE_<name>.
import { rmSync } from 'node:fs';
import { basename } from 'node:path';

const dir = process.env.STATE_dir;
// NOTE: only a folder this action made — never whatever a state says.
if (dir && basename(dir).startsWith('mainset-secrets-')) {
  rmSync(dir, { recursive: true, force: true });
}
