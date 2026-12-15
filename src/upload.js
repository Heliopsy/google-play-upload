// SPDX-License-Identifier: AGPL-3.0-only
// Google's resumable upload protocol, chunk by chunk:
//   POST <upload url>?uploadType=resumable  -> 200, Location: <session url>
//   PUT  <session url>  Content-Range: bytes a-b/total -> 308 + Range: bytes=0-n (send n+1 next)
//                                                       -> 200/201 + the resource (last chunk)
//   PUT  <session url>  Content-Range: bytes */total   -> where the server is, after a failure
// Every chunk has its own timeout. A failed or stalled chunk is retried with backoff from the
// byte Google confirms, so a dead connection costs one chunk, not the whole file.
import fs from 'node:fs';
import { backoffDelay, errorMessage, HttpError, isRetryableError, isRetryableStatus, retryAfterMs, sleep, withTimeout } from './http.js';
import { describe } from './play.js';

export const CHUNK_GRANULARITY = 256 * 1024;
const MB = 1024 * 1024;

function mb(bytes) {
  return (bytes / MB).toFixed(1);
}

function parseRange(headers) {
  const range = headers?.range;
  const m = /bytes=0-(\d+)/.exec(range || '');
  return m ? Number(m[1]) + 1 : 0;
}

function readChunk(fd, offset, length) {
  const buf = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buf, read, length - read, offset + read);
    if (n === 0) throw new Error(`file ended at ${offset + read} bytes, expected ${offset + length}`);
    read += n;
  }
  return buf;
}

export async function resumableUpload({
  play, initUrl, filePath, contentType = 'application/octet-stream', chunkSize = 8 * MB,
  chunkTimeoutMs = 120000, finalChunkTimeoutMs = 300000, processingTimeoutMs = 900000, retries = 6, signal, log = () => {},
  checkLanded = async () => null, pollIntervalMs = 10000,
}) {
  if (chunkSize % CHUNK_GRANULARITY !== 0) throw new Error(`chunk size must be a multiple of 256 KiB, got ${chunkSize}`);
  const size = fs.statSync(filePath).size;
  if (size === 0) throw new Error(`${filePath} is empty`);
  const fd = fs.openSync(filePath, 'r');
  const started = Date.now();
  let failures = 0; // consecutive failures without progress
  let lastError = null;

  const retryOrThrow = async (err, context) => {
    if (signal?.aborted) throw signal.reason;
    lastError = err;
    if (!isRetryableError(err) || failures >= retries) {
      const landed = await checkLanded().catch(() => null);
      if (landed) return landed;
      if (isRetryableError(err)) {
        throw new Error(`${context}: ${describe(err)}, gave up after ${retries} retries`, { cause: err });
      }
      throw err;
    }
    const wait = Math.max(backoffDelay(failures, play.backoff), retryAfterMs(err.headers));
    failures += 1;
    log(`${context}: ${describe(err)}, retrying in ${(wait / 1000).toFixed(1)} s (${failures}/${retries})`);
    await sleep(wait, signal);
    return null;
  };

  const startSession = async () => {
    const res = await play.call('POST', initUrl, {
      raw: true,
      headers: {
        'X-Upload-Content-Type': contentType,
        'X-Upload-Content-Length': String(size),
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: '',
      what: 'starting the upload session',
    });
    const location = res.headers.location;
    if (!location) throw new Error('Play started no upload session (no Location header)');
    return location;
  };

  const put = async (session, headers, body, timeoutMs) => {
    const s = withTimeout(signal, timeoutMs);
    const auth = await play.authHeaders(s);
    return play.client.request('PUT', session, { headers: { ...auth, ...headers }, body, signal: s });
  };

  // Asks the session how many bytes it holds. Returns {done, resource} or {offset} or {expired}.
  const query = async (session) => {
    const res = await put(session, { 'Content-Range': `bytes */${size}` }, null, chunkTimeoutMs);
    return interpret(res);
  };

  const interpret = (res) => {
    if (res.status === 200 || res.status === 201) return { done: true, resource: res.body ? JSON.parse(res.body) : {} };
    if (res.status === 308) return { offset: parseRange(res.headers) };
    if (res.status === 404 || res.status === 410) return { expired: true };
    throw new HttpError(`upload failed: ${errorMessage(res.status, res.body)}`, {
      status: res.status, body: res.body, headers: res.headers, retryable: isRetryableStatus(res.status),
    });
  };

  try {
    log(`uploading ${filePath}: ${mb(size)} MB in ${Math.ceil(size / chunkSize)} chunks of ${mb(chunkSize)} MB`);
    let session = await startSession();
    let offset = 0;
    let processingSince = 0;

    for (;;) {
      if (signal?.aborted) throw signal.reason;

      if (offset >= size) {
        // Every byte is in, Play is still processing the file. Poll until it answers.
        if (!processingSince) {
          processingSince = Date.now();
          log('all bytes sent, waiting for Play to process the file');
        }
        const landed = await checkLanded().catch(() => null);
        if (landed) return landed;
        if (Date.now() - processingSince > processingTimeoutMs) {
          throw new Error(`Play took the whole file but did not finish processing it within ${processingTimeoutMs / 1000} s`);
        }
        await sleep(pollIntervalMs, signal);
        try {
          // Play reports the bytes before the final chunk until it has processed the file, so
          // a short range here is no reason to send the final chunk again.
          const state = await query(session);
          if (state.done) return state.resource;
          if (state.expired) {
            const again = await checkLanded().catch(() => null);
            if (again) return again;
            log('the upload session expired, starting over');
            session = await startSession();
            offset = 0;
            processingSince = 0;
          }
        } catch (err) {
          if (signal?.aborted) throw signal.reason;
          if (!isRetryableError(err)) throw err;
          log(`asking Play about the upload: ${describe(err)}`);
        }
        continue;
      }

      const end = Math.min(offset + chunkSize, size);
      const final = end === size;
      const chunkStarted = Date.now();
      let res;
      try {
        const body = readChunk(fd, offset, end - offset);
        res = await put(session, {
          'Content-Type': contentType,
          'Content-Range': `bytes ${offset}-${end - 1}/${size}`,
        }, body, final ? Math.max(finalChunkTimeoutMs, chunkTimeoutMs) : chunkTimeoutMs);
      } catch (err) {
        if (final && err?.bodySent && !signal?.aborted && isRetryableError(err)) {
          // The whole file is with Play, which answers the last chunk only once it has
          // processed the bundle. Sending it again would start that over: wait instead.
          log(`final chunk sent, no answer in ${((Date.now() - chunkStarted) / 1000).toFixed(0)} s (${describe(err)}); `
            + `waiting up to ${processingTimeoutMs / 1000} s for Play to process the file`);
          offset = size;
          continue;
        }
        const context = final ? 'final chunk' : `chunk at ${mb(offset)} MB`;
        const landed = await retryOrThrow(err, context);
        if (landed) return landed;
        // Where did it stop? The status query, then Play's own list (the final chunk may
        // have landed and been processed while the response was lost).
        if (final) {
          const got = await checkLanded().catch(() => null);
          if (got) return got;
        }
        try {
          const state = await query(session);
          if (state.done) return state.resource;
          if (state.expired) {
            log('the upload session expired, starting over');
            session = await startSession();
            offset = 0;
          } else {
            if (state.offset !== offset) log(`resuming at ${mb(state.offset)} MB`);
            offset = state.offset;
          }
        } catch (qerr) {
          if (signal?.aborted) throw signal.reason;
          if (!isRetryableError(qerr)) throw qerr;
          log(`asking Play where the upload stopped: ${describe(qerr)}`);
        }
        continue;
      }

      let state;
      try {
        state = interpret(res);
      } catch (err) {
        const landed = await retryOrThrow(err, final ? 'final chunk' : `chunk at ${mb(offset)} MB`);
        if (landed) return landed;
        continue;
      }
      if (state.done) {
        const secs = (Date.now() - started) / 1000;
        log(`uploaded ${mb(size)} MB in ${secs.toFixed(1)} s (${mb(size / secs)} MB/s average)`);
        return state.resource;
      }
      if (state.expired) {
        const landed = await retryOrThrow(Object.assign(new Error('the upload session expired'), { retryable: true }), 'upload');
        if (landed) return landed;
        session = await startSession();
        offset = 0;
        continue;
      }
      const secs = Math.max((Date.now() - chunkStarted) / 1000, 0.001);
      const sent = state.offset - offset;
      if (sent <= 0) {
        // Play kept none of the chunk. Count it as a failure so this cannot loop forever.
        const landed = await retryOrThrow(
          Object.assign(new Error(`Play stored none of the chunk at ${mb(offset)} MB`), { retryable: true }),
          `chunk at ${mb(offset)} MB`,
        );
        if (landed) return landed;
        offset = state.offset;
        continue;
      }
      failures = 0;
      offset = state.offset;
      log(`  ${mb(offset)} / ${mb(size)} MB (${Math.floor((offset / size) * 100)}%), ${mb(sent / secs)} MB/s`);
    }
  } catch (err) {
    if (lastError && err !== lastError && !err.cause) err.cause = lastError;
    throw err;
  } finally {
    fs.closeSync(fd);
  }
}
