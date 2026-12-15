// SPDX-License-Identifier: AGPL-3.0-only
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFakePlay } from './fake-play.js';
import { run, DeadlineError } from '../src/run.js';

const KIB = 1024;
let fake;
let dir;
let logs;
let key;

function makeFile(name, size) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, crypto.randomBytes(size));
  return file;
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function inputs(overrides = {}) {
  return {
    serviceAccountJson: JSON.stringify({
      type: 'service_account', client_email: 'ci@example.iam.gserviceaccount.com', private_key: key, token_uri: fake.tokenUrl,
    }),
    packageName: 'com.example.app',
    files: [],
    tracks: ['internal'],
    status: 'completed',
    userFraction: undefined,
    releaseName: undefined,
    notes: new Map([['en-US', 'Bug fixes.']]),
    inAppUpdatePriority: undefined,
    changesNotSentForReview: false,
    mappingFile: undefined,
    debugSymbols: undefined,
    versionCodesToRetain: [],
    validateOnly: false,
    chunkSize: 256 * KIB,
    chunkTimeoutMs: 2000,
    finalChunkTimeoutMs: 2000,
    processingTimeoutMs: 5000,
    retries: 4,
    timeoutMs: 30000,
    ipFamily: 'auto',
    ...overrides,
  };
}

function go(overrides) {
  return run(inputs(overrides), {
    apiBase: fake.base, backoff: { baseMs: 5, capMs: 20 }, pollIntervalMs: 20,
    log: (l) => { logs.push(l); if (process.env.TEST_LOG) console.error(`${Date.now() % 100000} ${l}`); },
  });
}

beforeEach(async () => {
  fake = await startFakePlay();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-test-'));
  logs = [];
  key ??= crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
});

afterEach(async () => {
  await fake.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('uploads a bundle in chunks, sets the track and commits', async () => {
  const file = makeFile('app.aab', 1280 * KIB + 123);
  const result = await go({ files: [file] });
  assert.deepEqual(result, { editId: 'edit-1', versionCodes: [100], committed: true });
  assert.equal(fake.state.bundles.length, 1);
  assert.equal(fake.state.bundles[0].sha256, sha256(file));
  const session = [...fake.state.sessions.values()][0];
  assert.equal(session.puts, 6);
  assert.equal(session.contentType, 'application/octet-stream');
  assert.equal(fake.state.committed.length, 1);
  assert.deepEqual(fake.state.deleted, []);
  assert.deepEqual(fake.state.tracks.internal, [{ versionCodes: ['100'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Bug fixes.' }] }]);
  assert.ok(logs.some((l) => /1\.0 \/ 1\.3 MB \(\d+%\), [\d.]+ MB\/s/.test(l)), 'progress lines');
  assert.ok(logs.some((l) => /connected to 127\.0\.0\.1:\d+ at 127\.0\.0\.1 \(IPv4\)/.test(l)), 'address family line');
});

test('uploads an APK through the apks endpoint', async () => {
  const file = makeFile('app.apk', 300 * KIB);
  const result = await go({ files: [file] });
  assert.deepEqual(result.versionCodes, [100]);
  assert.equal(fake.state.apks.length, 1);
  assert.equal([...fake.state.sessions.values()][0].contentType, 'application/vnd.android.package-archive');
});

test('a stalled chunk times out and the upload resumes from the byte Play confirms', async () => {
  const file = makeFile('app.aab', 1536 * KIB);
  fake.state.hooks.chunk = ({ attempt }) => (attempt === 2 ? 'stall' : 'ok');
  const result = await go({ files: [file], chunkSize: 512 * KIB, chunkTimeoutMs: 300 });
  assert.equal(result.committed, true);
  assert.equal(fake.state.bundles[0].sha256, sha256(file));
  const session = [...fake.state.sessions.values()][0];
  assert.ok(session.queries >= 1, 'asked Play for the offset');
  assert.ok(logs.some((l) => /timed out, retrying/.test(l)));
  assert.ok(logs.some((l) => /resuming at 0\.8 MB/.test(l)), logs.join('\n'));
});

test('retries 503 and 429 answers', async () => {
  const file = makeFile('app.aab', 768 * KIB);
  fake.state.hooks.chunk = ({ attempt }) => ({ 1: 503, 3: 429, 4: 500 })[attempt] || 'ok';
  let inits = 0;
  fake.state.hooks.init = () => (++inits === 1 ? 503 : 'ok');
  let tokens = 0;
  fake.state.hooks.token = () => (++tokens === 1 ? 503 : 'ok');
  const result = await go({ files: [file] });
  assert.equal(result.committed, true);
  assert.equal(fake.state.bundles[0].sha256, sha256(file));
  assert.ok(logs.filter((l) => /retrying in/.test(l)).length >= 5, logs.join('\n'));
});

test('an expired upload session starts over', async () => {
  const file = makeFile('app.aab', 768 * KIB);
  let expired = false;
  fake.state.hooks.chunk = ({ start }) => (start > 0 && !expired ? ((expired = true), 'expire') : 'ok');
  const result = await go({ files: [file] });
  assert.equal(result.committed, true);
  assert.equal(fake.state.sessions.size, 1);
  assert.equal(fake.state.bundles[0].sha256, sha256(file));
  assert.ok(logs.some((l) => /session expired/.test(l)), logs.join('\n'));
});

test('gives up after the retries and deletes the edit', async () => {
  const file = makeFile('app.aab', 512 * KIB);
  fake.state.hooks.chunk = () => 503;
  await assert.rejects(go({ files: [file], retries: 2 }), /gave up after 2 retries/);
  assert.deepEqual(fake.state.deleted, ['edit-1']);
  assert.equal(fake.state.committed.length, 0);
});

test('a final chunk that never answers but landed on Play counts as uploaded', async () => {
  const file = makeFile('app.aab', 600 * KIB);
  fake.state.hooks.chunk = ({ final }) => (final ? 'land-and-hang' : 'ok');
  fake.state.hooks.query = () => 'hang';
  const result = await go({ files: [file], finalChunkTimeoutMs: 300, chunkTimeoutMs: 300 });
  assert.deepEqual(result.versionCodes, [100]);
  assert.equal(result.committed, true);
  assert.ok(logs.some((l) => /Play has the file \(version code 100\)/.test(l)), logs.join('\n'));
});

test('waits for Play to process a file it fully received', async () => {
  const file = makeFile('app.aab', 600 * KIB);
  fake.state.hooks.chunk = ({ final }) => (final ? 'take-and-hang' : 'ok');
  fake.state.hooks.query = (session) => {
    if (session.queries === 3) fake.state.landFile(session);
  };
  const result = await go({ files: [file], finalChunkTimeoutMs: 300, chunkTimeoutMs: 300 });
  assert.deepEqual(result.versionCodes, [100]);
  assert.equal(fake.state.bundles[0].sha256, sha256(file));
  const session = [...fake.state.sessions.values()][0];
  assert.equal(session.puts, 3, 'the final chunk is sent once');
  assert.equal(session.restarts, undefined);
  assert.ok(logs.some((l) => /final chunk sent, no answer/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /waiting for Play to process the file/.test(l)), logs.join('\n'));
});

test('the commit waits while Play still processes the bundle', async () => {
  const file = makeFile('app.aab', 300 * KIB);
  let commits = 0;
  fake.state.hooks.commit = () => (++commits <= 2 ? 'not-ready' : 'ok');
  const result = await go({ files: [file] });
  assert.equal(result.committed, true);
  assert.equal(commits, 3);
  assert.equal(logs.filter((l) => /still processing the upload, asking again/.test(l)).length, 2);
});

test('a file already on Play is not uploaded again', async () => {
  const file = makeFile('app.aab', 300 * KIB);
  fake.state.bundles.push({ versionCode: 57, sha1: 'x', sha256: sha256(file) });
  const result = await go({ files: [file] });
  assert.deepEqual(result.versionCodes, [57]);
  assert.equal(fake.state.sessions.size, 0);
  assert.deepEqual(fake.state.tracks.internal[0].versionCodes, ['57']);
  assert.ok(logs.some((l) => /already on Play as version code 57/.test(l)));
});

test('track and commit bodies carry every release field', async () => {
  const file = makeFile('app.aab', 300 * KIB);
  const mapping = makeFile('mapping.txt', 1000);
  await go({
    files: [file],
    tracks: ['beta', 'production'],
    status: 'inProgress',
    userFraction: 0.1,
    releaseName: '1.2.3',
    inAppUpdatePriority: 3,
    changesNotSentForReview: true,
    versionCodesToRetain: ['42'],
    mappingFile: mapping,
    notes: new Map([['en-US', 'Fixes.'], ['de-DE', 'Korrekturen.']]),
  });
  const expected = {
    versionCodes: ['42', '100'],
    status: 'inProgress',
    name: '1.2.3',
    userFraction: 0.1,
    inAppUpdatePriority: 3,
    releaseNotes: [{ language: 'en-US', text: 'Fixes.' }, { language: 'de-DE', text: 'Korrekturen.' }],
  };
  assert.deepEqual(fake.state.trackBodies, [
    { track: 'beta', releases: [expected] },
    { track: 'production', releases: [expected] },
  ]);
  assert.equal(fake.state.committed[0].query, '?changesNotSentForReview=true');
  assert.deepEqual(fake.state.deobfuscation, [{ editId: 'edit-1', versionCode: 100, type: 'proguard', size: 1000 }]);
});

test('validate-only validates the edit and deletes it', async () => {
  const file = makeFile('app.aab', 300 * KIB);
  const result = await go({ files: [file], validateOnly: true });
  assert.equal(result.committed, false);
  assert.deepEqual(fake.state.validated, ['edit-1']);
  assert.deepEqual(fake.state.deleted, ['edit-1']);
  assert.equal(fake.state.committed.length, 0);
});

test('an unknown track fails before the upload', async () => {
  const file = makeFile('app.aab', 300 * KIB);
  await assert.rejects(go({ files: [file], tracks: ['nope'] }), /track "nope" does not exist/);
  assert.equal(fake.state.sessions.size, 0);
  assert.deepEqual(fake.state.deleted, ['edit-1']);
});

test('the overall timeout stops a stuck upload and deletes the edit', async () => {
  const file = makeFile('app.aab', 1024 * KIB);
  fake.state.hooks.chunk = () => 'stall';
  fake.state.hooks.query = () => 'hang';
  const started = Date.now();
  await assert.rejects(go({ files: [file], chunkTimeoutMs: 60000, timeoutMs: 600 }), (err) => {
    assert.ok(err instanceof DeadlineError);
    assert.match(err.message, /timeout-minutes/);
    return true;
  });
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(fake.state.deleted, ['edit-1']);
});

test('a commit whose answer is lost is checked against the track', async () => {
  const file = makeFile('app.aab', 300 * KIB);
  fake.state.hooks.commit = (edit) => (edit.id === 'edit-1' ? 'commit-and-hang' : 'ok');
  // the commit request uses the longer of 120 s and the request timeout; shorten it here
  const result = await run(inputs({ files: [file], timeoutMs: 30000 }), {
    apiBase: fake.base, backoff: { baseMs: 5, capMs: 20 }, log: (l) => logs.push(l), commitTimeoutMs: 300,
  });
  assert.equal(result.committed, true);
  assert.ok(logs.some((l) => /checking whether it went through/.test(l)), logs.join('\n'));
  assert.deepEqual(fake.state.tracks.internal[0].versionCodes, ['100']);
});

test('the key and the token are masked', async () => {
  const file = makeFile('app.aab', 300 * KIB);
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = (s, ...rest) => (out.push(String(s)), write.call(process.stdout, s, ...rest));
  try {
    await go({ files: [file] });
  } finally {
    process.stdout.write = write;
  }
  const masks = out.filter((l) => l.startsWith('::add-mask::')).map((l) => l.slice(12).trim());
  assert.ok(masks.includes('ya29.fake-token-value'));
  const keyLine = key.split('\n')[1];
  assert.ok(masks.includes(keyLine));
  assert.ok(!logs.some((l) => l.includes('ya29.fake-token-value') || l.includes(keyLine)));
});
