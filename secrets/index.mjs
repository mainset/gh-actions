// What the runner starts (action.yml → main). The step itself is action.mjs.
import { main } from './action.mjs';

process.exitCode = await main();
