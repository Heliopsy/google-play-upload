// SPDX-License-Identifier: AGPL-3.0-only
// HTTP on node:http/node:https rather than fetch: it lets the action force the address
// family per request and report which address a connection actually went to, which is
// what you want to know when an upload stalls on a self-hosted runner.
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';

export class HttpError extends Error {
  constructor(message, { status = 0, body = '', headers = {}, retryable = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.headers = headers;
    this.retryable = retryable;
  }
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableStatus(status) {
  return RETRYABLE_STATUS.has(status);
}

// Network-level failures that are worth another try.
export function isRetryableError(err) {
  if (!err) return false;
  if (err instanceof HttpError || typeof err.retryable === 'boolean') return err.retryable;
  if (err.name === 'TimeoutError') return true;
  const code = err.code || err.cause?.code;
  return [
    'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT', 'ENETUNREACH',
    'ENETDOWN', 'EHOSTUNREACH', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_SOCKET', 'ERR_STREAM_PREMATURE_CLOSE',
  ].includes(code);
}

// Pulls Play's own message out of an error body: {"error":{"code":403,"message":"..."}}.
export function errorMessage(status, body) {
  try {
    const parsed = JSON.parse(body);
    const e = parsed.error;
    if (e && typeof e === 'object') {
      const reason = e.errors?.[0]?.reason || e.status;
      return `${e.message || 'unknown error'} (HTTP ${status}${reason ? `, ${reason}` : ''})`;
    }
    if (typeof e === 'string') return `${parsed.error_description || e} (HTTP ${status})`;
  } catch {
    // not JSON
  }
  const text = String(body || '').trim().slice(0, 300);
  return text ? `HTTP ${status}: ${text}` : `HTTP ${status}`;
}

export function createClient({ ipFamily = 'auto', log = () => {} } = {}) {
  const family = ipFamily === 'ipv4' ? 4 : ipFamily === 'ipv6' ? 6 : 0;
  if (family === 4) dns.setDefaultResultOrder('ipv4first');
  const agentOptions = { keepAlive: true, keepAliveMsecs: 15000, maxSockets: 4 };
  const agents = { 'http:': new http.Agent(agentOptions), 'https:': new https.Agent(agentOptions) };
  const reported = new Set();

  function report(host, socket) {
    if (reported.has(host) || !socket.remoteAddress) return;
    reported.add(host);
    const fam = socket.remoteFamily === 'IPv6' || socket.remoteAddress.includes(':') ? 'IPv6' : 'IPv4';
    log(`connected to ${host} at ${socket.remoteAddress} (${fam})`);
  }

  // Resolves with {status, headers, body} for any HTTP status; rejects on network errors,
  // timeouts and aborts. `signal` aborts the whole exchange, response body included.
  function request(method, url, { headers = {}, body, signal } = {}) {
    const u = new URL(url);
    const lib = u.protocol === 'http:' ? http : https;
    const payload = body === undefined || body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const allHeaders = { ...headers };
    if (payload) allHeaders['Content-Length'] = String(payload.length);
    else if (method !== 'GET' && method !== 'DELETE' && allHeaders['Content-Length'] === undefined) {
      allHeaders['Content-Length'] = '0';
    }

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      let settled = false;
      let bodySent = false;
      const options = { method, headers: allHeaders, agent: agents[u.protocol] };
      if (family) {
        options.family = family;
        options.autoSelectFamily = false;
      }
      const req = lib.request(u, options);
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        // Tells the caller whether the whole request body had left before the failure.
        if (fn === reject && value && typeof value === 'object') {
          try {
            value.bodySent = bodySent;
          } catch {
            // frozen error object
          }
        }
        signal?.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => {
        const reason = signal.reason ?? new Error('aborted');
        req.destroy(reason);
        finish(reject, reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      req.on('socket', (socket) => {
        if (socket.remoteAddress) report(u.host, socket);
        else socket.once('connect', () => report(u.host, socket));
      });
      req.on('error', (err) => finish(reject, err));
      req.on('response', (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', (err) => finish(reject, err));
        res.on('aborted', () => finish(reject, Object.assign(new Error('response aborted'), { code: 'ECONNRESET' })));
        res.on('end', () => {
          finish(resolve, {
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      req.on('finish', () => {
        bodySent = true;
      });
      if (payload) req.end(payload);
      else req.end();
    });
  }

  function close() {
    for (const agent of Object.values(agents)) agent.destroy();
  }

  return { request, close };
}

// Exponential backoff with jitter: base * 2^attempt, capped, then scaled by 0.5..1.
export function backoffDelay(attempt, { baseMs = 2000, capMs = 60000, random = Math.random } = {}) {
  const ceiling = Math.min(capMs, baseMs * 2 ** attempt);
  return Math.round(ceiling * (0.5 + random() * 0.5));
}

export function retryAfterMs(headers) {
  const value = headers?.['retry-after'];
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// One signal that fires on the overall deadline or on a per-request timeout.
export function withTimeout(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}
