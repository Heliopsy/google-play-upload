// SPDX-License-Identifier: AGPL-3.0-only
// The few pieces of @actions/core this action needs, on plain Node.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { EOL } from 'node:os';

export function getInput(name, env = process.env) {
  const value = env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`];
  return value === undefined ? '' : value.trim();
}

// Commands put a value on one line; escape what would break it.
function escapeData(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

export function info(message) {
  process.stdout.write(`${message}${EOL}`);
}

export function warning(message) {
  process.stdout.write(`::warning::${escapeData(message)}${EOL}`);
}

export function error(message) {
  process.stdout.write(`::error::${escapeData(message)}${EOL}`);
}

export function debug(message) {
  process.stdout.write(`::debug::${escapeData(message)}${EOL}`);
}

// Masks every line of a value: the runner masks line by line, so a multi-line PEM key
// is only hidden when each of its lines is registered.
export function setSecret(value) {
  if (!value) return;
  for (const line of String(value).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length >= 4) process.stdout.write(`::add-mask::${trimmed}${EOL}`);
  }
}

export function startGroup(name) {
  process.stdout.write(`::group::${escapeData(name)}${EOL}`);
}

export function endGroup() {
  process.stdout.write(`::endgroup::${EOL}`);
}

export function setOutput(name, value, env = process.env) {
  const file = env.GITHUB_OUTPUT;
  const text = String(value);
  if (!file) {
    info(`output ${name}=${text}`);
    return;
  }
  const delimiter = `ghadelimiter_${crypto.randomUUID()}`;
  fs.appendFileSync(file, `${name}<<${delimiter}${EOL}${text}${EOL}${delimiter}${EOL}`);
}
