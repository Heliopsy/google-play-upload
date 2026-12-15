// SPDX-License-Identifier: AGPL-3.0-only
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as core from './actions.js';
import { parseServiceAccount, TokenSource } from './auth.js';
import { createClient, sleep } from './http.js';
import { DEFAULT_API_BASE, describe, Play } from './play.js';
import { resumableUpload } from './upload.js';

export class DeadlineError extends Error {
  constructor(minutes) {
    super(`gave up after the ${minutes} minute timeout (timeout-minutes)`);
    this.name = 'DeadlineError';
  }
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

export function buildRelease(inputs, versionCodes) {
  const release = {
    versionCodes: [...inputs.versionCodesToRetain, ...versionCodes.map(String)],
    status: inputs.status,
  };
  if (inputs.releaseName) release.name = inputs.releaseName;
  if (inputs.userFraction !== undefined) release.userFraction = inputs.userFraction;
  if (inputs.inAppUpdatePriority !== undefined) release.inAppUpdatePriority = inputs.inAppUpdatePriority;
  if (inputs.notes.size) release.releaseNotes = [...inputs.notes].map(([language, text]) => ({ language, text }));
  return release;
}

// Has the track the version codes we meant to put there? Asked through a fresh edit after a
// commit that may or may not have gone through.
async function tracksHold(play, tracks, versionCodes) {
  const edit = await play.insertEdit();
  try {
    for (const track of tracks) {
      const t = await play.getTrack(edit.id, track);
      const codes = new Set((t.releases || []).flatMap((r) => r.versionCodes || []).map(String));
      if (!versionCodes.every((v) => codes.has(String(v)))) return false;
    }
    return true;
  } finally {
    await play.deleteEdit(edit.id).catch(() => {});
  }
}

// Play refuses the commit while a bundle of the edit is still being processed
// ("Some of the Android App Bundle uploads are not completed yet"). Wait and ask again.
const NOT_PROCESSED = /uploads are not completed yet|still being processed|not yet processed/i;

async function commitWhenProcessed(play, editId, inputs, { signal, log, pollIntervalMs }) {
  const since = Date.now();
  let wait = Math.max(pollIntervalMs, 1);
  for (;;) {
    try {
      return await play.commitEdit(editId, { changesNotSentForReview: inputs.changesNotSentForReview });
    } catch (err) {
      if (err.status !== 400 || !NOT_PROCESSED.test(err.message)) throw err;
      if (Date.now() - since + wait > inputs.processingTimeoutMs) {
        throw new Error(`Play was still processing the upload after ${inputs.processingTimeoutMs / 1000} s: ${err.message}`);
      }
      log(`commit: Play is still processing the upload, asking again in ${(wait / 1000).toFixed(0)} s`);
      await sleep(wait, signal);
      wait = Math.min(wait * 1.5, 60000);
    }
  }
}

export async function run(inputs, {
  apiBase = process.env.GOOGLE_PLAY_UPLOAD_API_BASE || DEFAULT_API_BASE,
  tokenUrl = process.env.GOOGLE_PLAY_UPLOAD_TOKEN_URL,
  backoff = {},
  pollIntervalMs = 10000,
  commitTimeoutMs,
  log = core.info,
} = {}) {
  const sa = parseServiceAccount(inputs.serviceAccountJson);
  core.setSecret(sa.private_key);
  if (sa.private_key_id) core.setSecret(sa.private_key_id);

  const deadline = new AbortController();
  const minutes = +(inputs.timeoutMs / 60000).toFixed(2);
  const timer = setTimeout(() => deadline.abort(new DeadlineError(minutes)), inputs.timeoutMs);
  const signal = deadline.signal;

  const client = createClient({ ipFamily: inputs.ipFamily, log });
  const tokens = new TokenSource(sa, { client, tokenUrl, onToken: core.setSecret });
  const play = new Play({
    client, tokens, packageName: inputs.packageName, apiBase, signal, retries: inputs.retries,
    requestTimeoutMs: Math.max(60000, inputs.chunkTimeoutMs), commitTimeoutMs, backoff, log,
  });

  let editId = null;
  let committed = false;
  try {
    log(`ip family: ${inputs.ipFamily}`);
    const edit = await play.insertEdit();
    editId = edit.id;
    log(`created edit ${editId}`);
    core.setOutput('edit-id', editId);

    // Fail on a wrong track name now, not after the upload.
    for (const track of inputs.tracks) {
      await play.getTrack(editId, track).catch((err) => {
        if (err.status === 404) throw new Error(`track "${track}" does not exist for ${inputs.packageName}`);
        throw err;
      });
    }

    let bundles = null;
    let apks = null;
    const versionCodes = [];
    for (const file of inputs.files) {
      const isBundle = path.extname(file).toLowerCase() === '.aab';
      const kind = isBundle ? 'bundles' : 'apks';
      const sha256 = await sha256File(file);
      const list = async () => (isBundle ? play.listBundles(editId) : play.listApks(editId));
      if (isBundle) bundles ??= await list();
      else apks ??= await list();
      const known = (isBundle ? bundles : apks).find((b) => b.sha256 === sha256);
      if (known) {
        log(`${path.basename(file)} is already on Play as version code ${known.versionCode}, not uploading it again`);
        versionCodes.push(known.versionCode);
        continue;
      }
      core.startGroup(`Upload ${path.basename(file)}`);
      const started = Date.now();
      try {
        const resource = await resumableUpload({
          play,
          initUrl: play.uploadUrl(`/edits/${editId}/${kind}?uploadType=resumable`),
          filePath: file,
          contentType: isBundle ? 'application/octet-stream' : 'application/vnd.android.package-archive',
          chunkSize: inputs.chunkSize,
          chunkTimeoutMs: inputs.chunkTimeoutMs,
          finalChunkTimeoutMs: inputs.finalChunkTimeoutMs,
          processingTimeoutMs: inputs.processingTimeoutMs,
          retries: inputs.retries,
          signal,
          log,
          pollIntervalMs,
          // The #172 case: the response was lost but Play has the file.
          checkLanded: async () => {
            const found = (await list()).find((b) => b.sha256 === sha256);
            if (found) log(`Play has the file (version code ${found.versionCode}) although the upload did not answer`);
            return found || null;
          },
        });
        const versionCode = resource.versionCode;
        if (!versionCode) throw new Error(`Play returned no version code for ${file}`);
        log(`${path.basename(file)}: version code ${versionCode} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
        versionCodes.push(versionCode);
      } finally {
        core.endGroup();
      }
    }

    for (const [input, type] of [['mappingFile', 'proguard'], ['debugSymbols', 'nativeCode']]) {
      if (!inputs[input]) continue;
      for (const code of versionCodes) {
        await play.uploadDeobfuscation(editId, code, type, inputs[input]);
        log(`uploaded ${type} deobfuscation file for version code ${code}`);
      }
    }

    const release = buildRelease(inputs, versionCodes);
    for (const track of inputs.tracks) {
      await play.updateTrack(editId, track, { track, releases: [release] });
      log(`track ${track}: version codes ${release.versionCodes.join(', ')}, ${release.status}`
        + `${release.userFraction !== undefined ? ` to ${release.userFraction * 100}%` : ''}`);
    }
    core.setOutput('version-codes', versionCodes.join(','));

    if (inputs.validateOnly) {
      await play.validateEdit(editId);
      log('Play accepts the edit (validate-only, nothing committed)');
      return { editId, versionCodes, committed: false };
    }

    try {
      await commitWhenProcessed(play, editId, inputs, { signal, log, pollIntervalMs });
    } catch (err) {
      if (signal.aborted || (err.status && err.status < 500 && err.status !== 429 && err.status !== 408)) throw err;
      log(`commit: ${describe(err)}; checking whether it went through`);
      if (!(await tracksHold(play, inputs.tracks, versionCodes))) throw err;
    }
    committed = true;
    log(`committed edit ${editId}`);
    return { editId, versionCodes, committed: true };
  } catch (err) {
    if (signal.aborted && signal.reason instanceof DeadlineError && err !== signal.reason) {
      throw Object.assign(signal.reason, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (editId && !committed) {
      // Its own deadline: the overall one may be what brought us here.
      await play.deleteEdit(editId, AbortSignal.timeout(30000))
        .then(() => log(`deleted edit ${editId}`))
        .catch((e) => log(`could not delete edit ${editId}: ${describe(e)} (Play drops it on its own later)`));
    }
    client.close();
  }
}
