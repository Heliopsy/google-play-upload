// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkNotesLength, parseReleaseNotes, readInputs, splitList } from '../src/inputs.js';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-inputs-'));
}

function env(values) {
  const out = {};
  for (const [k, v] of Object.entries(values)) out[`INPUT_${k.toUpperCase()}`] = v;
  return out;
}

function base(dir, extra = {}) {
  fs.writeFileSync(path.join(dir, 'app-release.aab'), 'x');
  return env({ 'service-account-json': '{}', 'package-name': 'com.example.app', 'release-files': 'app-release.aab', ...extra });
}

test('lists split on commas and newlines', () => {
  assert.deepEqual(splitList(' a, b\nc,,\n '), ['a', 'b', 'c']);
});

test('release notes: plain text is one language', () => {
  assert.deepEqual([...parseReleaseNotes('fix: a crash\nfaster loading')], [['en-US', 'fix: a crash\nfaster loading']]);
  assert.deepEqual([...parseReleaseNotes('Hallo', 'de-DE')], [['de-DE', 'Hallo']]);
});

test('release notes: language lines, continued on the following lines', () => {
  const notes = parseReleaseNotes('en-US: Fixes.\nMore fixes.\nes-419: Arreglos.\n\nzh-TW: 修正');
  assert.deepEqual([...notes], [['en-US', 'Fixes.\nMore fixes.'], ['es-419', 'Arreglos.'], ['zh-TW', '修正']]);
});

test('notes over 500 characters fail unless truncation is asked for', () => {
  const long = new Map([['en-US', 'a'.repeat(501)], ['de-DE', 'ok']]);
  assert.throws(() => checkNotesLength(new Map(long)), /over Play's 500 character limit: en-US \(501\)/);
  const cut = checkNotesLength(new Map(long), { truncate: true });
  assert.equal([...cut.get('en-US')].length, 500);
  assert.equal(cut.get('de-DE'), 'ok');
  // characters, not bytes
  assert.doesNotThrow(() => checkNotesLength(new Map([['ja-JP', 'あ'.repeat(500)]])));
});

test('readInputs: defaults', () => {
  const dir = tmpdir();
  const i = readInputs(base(dir), dir);
  assert.deepEqual(i.files, [path.join(dir, 'app-release.aab')]);
  assert.deepEqual(i.tracks, ['internal']);
  assert.equal(i.status, 'completed');
  assert.equal(i.chunkSize, 8 * 1024 * 1024);
  assert.equal(i.retries, 6);
  assert.equal(i.ipFamily, 'auto');
  assert.equal(i.notes.size, 0);
});

test('readInputs: globs and several files', () => {
  const dir = tmpdir();
  fs.mkdirSync(path.join(dir, 'out/a'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'out/a/one.apk'), 'x');
  fs.writeFileSync(path.join(dir, 'out/two.apk'), 'x');
  const i = readInputs(base(dir, { 'release-files': 'out/**/*.apk,\napp-release.aab' }), dir);
  assert.deepEqual(i.files.map((f) => path.relative(dir, f)), ['out/a/one.apk', 'out/two.apk', 'app-release.aab']);
  assert.throws(() => readInputs(base(dir, { 'release-files': 'nothing/*.aab' }), dir), /nothing matches/);
});

test('readInputs: whatsnew directory, the r0adkll layout', () => {
  const dir = tmpdir();
  fs.mkdirSync(path.join(dir, 'whatsnew'));
  fs.writeFileSync(path.join(dir, 'whatsnew/whatsnew-en-US'), 'Fixes.\n');
  fs.writeFileSync(path.join(dir, 'whatsnew/whatsnew-fr-FR'), 'Corrections.');
  fs.writeFileSync(path.join(dir, 'whatsnew/README'), 'ignored');
  const i = readInputs(base(dir, { 'whatsnew-directory': 'whatsnew' }), dir);
  assert.deepEqual([...i.notes], [['en-US', 'Fixes.'], ['fr-FR', 'Corrections.']]);
  fs.writeFileSync(path.join(dir, 'whatsnew/whatsnew-de-DE'), 'x'.repeat(600));
  assert.throws(() => readInputs(base(dir, { 'whatsnew-directory': 'whatsnew' }), dir), /de-DE \(600\)/);
});

test('readInputs: rejects bad values before any request', () => {
  const dir = tmpdir();
  assert.throws(() => readInputs(base(dir, { status: 'live' }), dir), /status must be one of/);
  assert.throws(() => readInputs(base(dir, { 'user-fraction': '0.5' }), dir), /needs status inProgress/);
  assert.throws(() => readInputs(base(dir, { status: 'inProgress' }), dir), /needs a user-fraction/);
  assert.throws(() => readInputs(base(dir, { status: 'inProgress', 'user-fraction': '1' }), dir), /above 0 and below 1/);
  assert.throws(() => readInputs(base(dir, { 'package-name': 'nope' }), dir), /package-name/);
  assert.throws(() => readInputs(base(dir, { 'ip-family': 'ipv5' }), dir), /ip-family/);
  assert.throws(() => readInputs(base(dir, { 'in-app-update-priority': '7' }), dir), /in-app-update-priority/);
  assert.throws(() => readInputs(base(dir, { 'release-notes': 'x', 'whatsnew-directory': '.' }), dir), /not both/);
  assert.throws(() => readInputs(base(dir, { 'validate-only': 'maybe' }), dir), /true or false/);
  const i = readInputs(base(dir, { status: 'inProgress', 'user-fraction': '0.25', 'chunk-size-mb': '1', tracks: 'beta, production' }), dir);
  assert.equal(i.userFraction, 0.25);
  assert.equal(i.chunkSize, 1024 * 1024);
  assert.deepEqual(i.tracks, ['beta', 'production']);
});
