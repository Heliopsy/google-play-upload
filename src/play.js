// SPDX-License-Identifier: AGPL-3.0-only
// Android Publisher API v3: the edit lifecycle, tracks and the small uploads.
import fs from 'node:fs';
import {
  backoffDelay, errorMessage, HttpError, isRetryableError, isRetryableStatus, retryAfterMs, sleep, withTimeout,
} from './http.js';

export const DEFAULT_API_BASE = 'https://androidpublisher.googleapis.com';

export class Play {
  constructor({ client, tokens, packageName, apiBase = DEFAULT_API_BASE, signal, retries = 5,
    requestTimeoutMs = 60000, commitTimeoutMs, backoff = {}, log = () => {} }) {
    this.commitTimeoutMs = commitTimeoutMs ?? Math.max(requestTimeoutMs, 120000);
    this.client = client;
    this.tokens = tokens;
    this.packageName = packageName;
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.signal = signal;
    this.retries = retries;
    this.requestTimeoutMs = requestTimeoutMs;
    this.backoff = backoff;
    this.log = log;
  }

  appUrl(path = '') {
    return `${this.apiBase}/androidpublisher/v3/applications/${encodeURIComponent(this.packageName)}${path}`;
  }

  uploadUrl(path) {
    return `${this.apiBase}/upload/androidpublisher/v3/applications/${encodeURIComponent(this.packageName)}${path}`;
  }

  async authHeaders(signal) {
    return { Authorization: `Bearer ${await this.tokens.get(signal)}` };
  }

  // One API call with retries on network errors, timeouts, 429 and 5xx.
  // `signal` replaces the overall deadline (cleanup after it has passed uses its own).
  async call(method, url, { json, body, headers = {}, timeoutMs = this.requestTimeoutMs, retries = this.retries,
    what = `${method} ${url}`, signal = this.signal, raw = false } = {}) {
    let attempt = 0;
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      let err;
      try {
        const requestSignal = withTimeout(signal, timeoutMs);
        const allHeaders = { ...(await this.authHeaders(requestSignal)), ...headers };
        let payload = body;
        if (json !== undefined) {
          payload = JSON.stringify(json);
          allHeaders['Content-Type'] = 'application/json; charset=UTF-8';
        }
        const res = await this.client.request(method, url, { headers: allHeaders, body: payload, signal: requestSignal });
        if (res.status >= 200 && res.status < 300) {
          if (raw) return res;
          return res.body ? JSON.parse(res.body) : {};
        }
        err = new HttpError(`${what} failed: ${errorMessage(res.status, res.body)}`, {
          status: res.status, body: res.body, headers: res.headers, retryable: isRetryableStatus(res.status),
        });
      } catch (e) {
        if (signal?.aborted) throw signal.reason;
        err = e;
      }
      if (!isRetryableError(err) || attempt >= retries) throw err;
      const wait = Math.max(backoffDelay(attempt, this.backoff), retryAfterMs(err.headers));
      this.log(`${what}: ${describe(err)}, retrying in ${(wait / 1000).toFixed(1)} s (${attempt + 1}/${retries})`);
      attempt += 1;
      await sleep(wait, signal);
    }
  }

  insertEdit() {
    return this.call('POST', this.appUrl('/edits'), { json: {}, what: 'creating an edit' });
  }

  deleteEdit(editId, signal) {
    return this.call('DELETE', this.appUrl(`/edits/${editId}`), {
      what: 'deleting the edit', retries: 2, timeoutMs: 20000, signal,
    });
  }

  validateEdit(editId) {
    return this.call('POST', this.appUrl(`/edits/${editId}:validate`), { what: 'validating the edit' });
  }

  // Not retried on its own: a commit that timed out may have gone through, and a second
  // commit of the same edit fails. The caller checks the tracks instead.
  commitEdit(editId, { changesNotSentForReview = false } = {}) {
    const query = changesNotSentForReview ? '?changesNotSentForReview=true' : '';
    return this.call('POST', this.appUrl(`/edits/${editId}:commit${query}`), {
      what: 'committing the edit', retries: 0, timeoutMs: this.commitTimeoutMs,
    });
  }

  getTrack(editId, track) {
    return this.call('GET', this.appUrl(`/edits/${editId}/tracks/${encodeURIComponent(track)}`), {
      what: `reading track "${track}"`,
    });
  }

  updateTrack(editId, track, body) {
    return this.call('PUT', this.appUrl(`/edits/${editId}/tracks/${encodeURIComponent(track)}`), {
      json: body, what: `updating track "${track}"`,
    });
  }

  async listBundles(editId) {
    const res = await this.call('GET', this.appUrl(`/edits/${editId}/bundles`), { what: 'listing bundles' });
    return res.bundles || [];
  }

  async listApks(editId) {
    const res = await this.call('GET', this.appUrl(`/edits/${editId}/apks`), { what: 'listing APKs' });
    return (res.apks || []).map((a) => ({ versionCode: a.versionCode, sha1: a.binary?.sha1, sha256: a.binary?.sha256 }));
  }

  // Small files (mapping.txt, native symbols) go up in one media request.
  async uploadDeobfuscation(editId, versionCode, type, filePath) {
    const data = fs.readFileSync(filePath);
    return this.call('POST', this.uploadUrl(`/edits/${editId}/apks/${versionCode}/deobfuscationFiles/${type}?uploadType=media`), {
      body: data,
      headers: { 'Content-Type': 'application/octet-stream' },
      what: `uploading ${type} deobfuscation file for version code ${versionCode}`,
      timeoutMs: Math.max(this.requestTimeoutMs, 300000),
    });
  }
}

export function describe(err) {
  if (!err) return 'unknown error';
  if (err.name === 'TimeoutError') return 'timed out';
  if (err instanceof HttpError) return err.message;
  const code = err.code || err.cause?.code;
  return code ? `${code}${err.message && !err.message.includes(code) ? ` (${err.message})` : ''}` : err.message;
}
