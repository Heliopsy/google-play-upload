// SPDX-License-Identifier: AGPL-3.0-only
// The action as the runner starts it: node src/main.js with INPUT_* variables.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakePlay } from './fake-play.js';

const main = fileURLToPath(new URL('../src/main.js', import.meta.url));
const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });

function runAction(fake, inputs, dir) {
  const env = {
    PATH: process.env.PATH,
    GITHUB_OUTPUT: path.join(dir, 'output'),
    GOOGLE_PLAY_UPLOAD_API_BASE: fake.base,
    GOOGLE_PLAY_UPLOAD_TOKEN_URL: fake.tokenUrl,
  };
  for (const [k, v] of Object.entries(inputs)) env[`INPUT_${k.toUpperCase()}`] = v;
  return new Promise((resolve) => {
    execFile(process.execPath, [main], { env, cwd: dir }, (err, stdout) => resolve({ code: err?.code ?? 0, stdout }));
  });
}

test('the action uploads, commits and writes its outputs', async () => {
  const fake = await startFakePlay();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-main-'));
  try {
    fs.mkdirSync(path.join(dir, 'whatsnew'));
    fs.writeFileSync(path.join(dir, 'whatsnew/whatsnew-en-US'), 'Fixes.');
    fs.writeFileSync(path.join(dir, 'app.aab'), crypto.randomBytes(600 * 1024));
    const { code, stdout } = await runAction(fake, {
      'service-account-json': JSON.stringify({ type: 'service_account', client_email: 'ci@x.iam.gserviceaccount.com', private_key: key }),
      'package-name': 'com.example.app',
      'release-files': '*.aab',
      'whatsnew-directory': 'whatsnew',
      'chunk-size-mb': '0.25',
    }, dir);
    assert.equal(code, 0, stdout);
    const output = fs.readFileSync(path.join(dir, 'output'), 'utf8');
    assert.match(output, /^edit-id<<ghadelimiter_[\w-]+\nedit-1\n/m);
    assert.match(output, /^version-codes<<ghadelimiter_[\w-]+\n100\n/m);
    assert.match(stdout, /^  0\.5 \/ 0\.6 MB \(85%\), [\d.]+ MB\/s$/m);
    assert.match(stdout, /^uploaded 0\.6 MB in /m);
    assert.equal(fake.state.committed.length, 1);
    assert.deepEqual(fake.state.tracks.internal[0].releaseNotes, [{ language: 'en-US', text: 'Fixes.' }]);
  } finally {
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failure is an error annotation with the reason and a non-zero exit', async () => {
  const fake = await startFakePlay();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-main-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.aab'), 'x');
    const { code, stdout } = await runAction(fake, {
      'service-account-json': JSON.stringify({ type: 'service_account', client_email: 'ci@x.iam.gserviceaccount.com', private_key: key }),
      'package-name': 'com.example.app',
      'release-files': 'app.aab',
      tracks: 'closed-beta',
    }, dir);
    assert.equal(code, 1);
    assert.match(stdout, /^::error::track "closed-beta" does not exist for com.example.app$/m);
    assert.deepEqual(fake.state.deleted, ['edit-1']);
  } finally {
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
