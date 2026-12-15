// SPDX-License-Identifier: AGPL-3.0-only
// Reads and checks every input before anything talks to Play, so a typo fails in a
// second instead of after a 100 MB upload.
import fs from 'node:fs';
import path from 'node:path';
import { getInput } from './actions.js';

export const NOTES_LIMIT = 500;
const STATUSES = ['completed', 'inProgress', 'draft', 'halted'];
// A language line in release-notes: "en-US: text", "es-419: text", "zh-TW: text".
const LANG_LINE = /^([a-z]{2,3}-(?:[A-Z]{2}|[0-9]{3}))\s*:\s?(.*)$/;

export function splitList(value) {
  return String(value || '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function bool(name, value, fallback = false) {
  if (value === '') return fallback;
  if (/^(true|yes|1)$/i.test(value)) return true;
  if (/^(false|no|0)$/i.test(value)) return false;
  throw new Error(`${name} must be true or false, got "${value}"`);
}

function number(name, value, fallback, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || (integer && !Number.isInteger(n)) || n < min || n > max) {
    throw new Error(`${name} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max}, got "${value}"`);
  }
  return n;
}

export function expandFiles(patterns, cwd = process.cwd()) {
  const files = [];
  for (const pattern of patterns) {
    const matches = /[*?[{]/.test(pattern)
      ? fs.globSync(pattern, { cwd }).map((p) => path.resolve(cwd, p)).sort()
      : [path.resolve(cwd, pattern)];
    const existing = matches.filter((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (existing.length === 0) throw new Error(`release-files: nothing matches "${pattern}"`);
    for (const file of existing) {
      const ext = path.extname(file).toLowerCase();
      if (ext !== '.aab' && ext !== '.apk') throw new Error(`release-files: ${file} is neither .aab nor .apk`);
      if (!files.includes(file)) files.push(file);
    }
  }
  return files;
}

// "en-US: text" lines start a language; lines after it continue it. Text without any
// language line is one note in `defaultLanguage`.
export function parseReleaseNotes(text, defaultLanguage = 'en-US') {
  const notes = new Map();
  if (!text || !text.trim()) return notes;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (!lines.some((l) => LANG_LINE.test(l))) {
    notes.set(defaultLanguage, text.trim());
    return notes;
  }
  let current = null;
  for (const line of lines) {
    const m = LANG_LINE.exec(line);
    if (m) {
      current = m[1];
      notes.set(current, m[2]);
    } else if (current) {
      notes.set(current, `${notes.get(current)}\n${line}`);
    } else if (line.trim()) {
      throw new Error(`release-notes: "${line.trim()}" comes before any "<language>: " line`);
    }
  }
  for (const [lang, value] of notes) notes.set(lang, value.trim());
  return notes;
}

// whatsnew-<language> files, the layout r0adkll/upload-google-play reads.
export function readWhatsNewDirectory(dir) {
  const notes = new Map();
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`whatsnew-directory: ${dir} is not a directory`);
  for (const name of fs.readdirSync(dir).sort()) {
    const m = /^whatsnew-(.+)$/.exec(name);
    if (!m) continue;
    const text = fs.readFileSync(path.join(dir, name), 'utf8').trim();
    if (text) notes.set(m[1], text);
  }
  if (notes.size === 0) throw new Error(`whatsnew-directory: no whatsnew-<language> files in ${dir}`);
  return notes;
}

// Play rejects notes over 500 characters per language, after the upload. Check first.
export function checkNotesLength(notes, { truncate = false, warn = () => {} } = {}) {
  const tooLong = [];
  for (const [lang, text] of notes) {
    const chars = [...text];
    if (chars.length <= NOTES_LIMIT) continue;
    if (truncate) {
      notes.set(lang, chars.slice(0, NOTES_LIMIT - 1).join('').trimEnd() + '…');
      warn(`release notes for ${lang} were ${chars.length} characters, cut to ${NOTES_LIMIT}`);
    } else {
      tooLong.push(`${lang} (${chars.length})`);
    }
  }
  if (tooLong.length) {
    throw new Error(`release notes over Play's ${NOTES_LIMIT} character limit: ${tooLong.join(', ')}. `
      + 'Shorten them, or set truncate-release-notes: true');
  }
  return notes;
}

export function readInputs(env = process.env, cwd = process.cwd()) {
  const get = (name) => getInput(name, env);
  const serviceAccountJson = get('service-account-json');
  if (!serviceAccountJson) throw new Error('service-account-json is required');
  const packageName = get('package-name');
  if (!/^[A-Za-z][\w]*(\.[A-Za-z][\w]*)+$/.test(packageName)) {
    throw new Error(`package-name must be an application id like com.example.app, got "${packageName}"`);
  }

  const files = expandFiles(splitList(get('release-files')), cwd);
  if (files.length === 0) throw new Error('release-files is required');

  const tracks = splitList(get('tracks') || 'internal');
  const status = get('status') || 'completed';
  if (!STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(', ')}, got "${status}"`);

  const userFraction = get('user-fraction') === '' ? undefined
    : number('user-fraction', get('user-fraction'), undefined, { min: 0, max: 1 });
  if (userFraction !== undefined) {
    if (userFraction <= 0 || userFraction >= 1) throw new Error('user-fraction must be above 0 and below 1');
    if (status !== 'inProgress' && status !== 'halted') {
      throw new Error(`user-fraction needs status inProgress or halted, not ${status}`);
    }
  } else if (status === 'inProgress') {
    throw new Error('status inProgress needs a user-fraction (a staged rollout, e.g. 0.1)');
  }

  const inAppUpdatePriority = get('in-app-update-priority') === '' ? undefined
    : number('in-app-update-priority', get('in-app-update-priority'), undefined, { min: 0, max: 5, integer: true });

  const notesText = get('release-notes');
  const whatsnewDir = get('whatsnew-directory');
  if (notesText && whatsnewDir) throw new Error('set release-notes or whatsnew-directory, not both');
  const notes = whatsnewDir
    ? readWhatsNewDirectory(path.resolve(cwd, whatsnewDir))
    : parseReleaseNotes(notesText, get('release-notes-language') || 'en-US');
  checkNotesLength(notes, { truncate: bool('truncate-release-notes', get('truncate-release-notes')) });

  const optionalFile = (name) => {
    const value = get(name);
    if (!value) return undefined;
    const file = path.resolve(cwd, value);
    if (!fs.existsSync(file)) throw new Error(`${name}: ${value} does not exist`);
    return file;
  };

  const chunkSizeMb = number('chunk-size-mb', get('chunk-size-mb'), 8, { min: 0.25, max: 256 });
  const chunkSize = Math.round((chunkSizeMb * 1024 * 1024) / (256 * 1024)) * 256 * 1024;

  const ipFamily = get('ip-family') || 'auto';
  if (!['auto', 'ipv4', 'ipv6'].includes(ipFamily)) throw new Error(`ip-family must be auto, ipv4 or ipv6, got "${ipFamily}"`);

  const versionCodesToRetain = splitList(get('version-codes-to-retain')).map((v) => {
    if (!/^\d+$/.test(v)) throw new Error(`version-codes-to-retain: "${v}" is not a version code`);
    return v;
  });

  return {
    serviceAccountJson,
    packageName,
    files,
    tracks,
    status,
    userFraction,
    releaseName: get('release-name') || undefined,
    notes,
    inAppUpdatePriority,
    changesNotSentForReview: bool('changes-not-sent-for-review', get('changes-not-sent-for-review')),
    mappingFile: optionalFile('mapping-file'),
    debugSymbols: optionalFile('debug-symbols'),
    versionCodesToRetain,
    validateOnly: bool('validate-only', get('validate-only')),
    chunkSize,
    chunkTimeoutMs: number('chunk-timeout-seconds', get('chunk-timeout-seconds'), 120, { min: 5 }) * 1000,
    finalChunkTimeoutMs: number('final-chunk-timeout-seconds', get('final-chunk-timeout-seconds'), 300, { min: 5 }) * 1000,
    processingTimeoutMs: number('processing-timeout-seconds', get('processing-timeout-seconds'), 1800, { min: 10 }) * 1000,
    retries: number('retries', get('retries'), 6, { min: 0, max: 50, integer: true }),
    timeoutMs: number('timeout-minutes', get('timeout-minutes'), 45, { min: 0.05 }) * 60 * 1000,
    ipFamily,
  };
}
