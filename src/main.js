// SPDX-License-Identifier: AGPL-3.0-only
import * as core from './actions.js';
import { readInputs } from './inputs.js';
import { run } from './run.js';
import { describe } from './play.js';

try {
  const inputs = readInputs();
  await run(inputs);
} catch (err) {
  let message = describe(err);
  if (err.cause && err.cause !== err) message += ` (last error: ${describe(err.cause)})`;
  core.error(message);
  process.exitCode = 1;
}
