// SPDX-License-Identifier: AGPL-3.0-only
// Service-account OAuth: an RS256 JWT exchanged for an access token (RFC 7523).
import crypto from 'node:crypto';
import { errorMessage, HttpError, isRetryableStatus } from './http.js';

export const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
export const DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token';

export function parseServiceAccount(text) {
  let sa;
  try {
    sa = JSON.parse(text);
  } catch {
    throw new Error('service-account-json is not valid JSON (paste the whole key file as the secret)');
  }
  if (!sa || typeof sa !== 'object') throw new Error('service-account-json is not a JSON object');
  if (sa.type && sa.type !== 'service_account') {
    throw new Error(`service-account-json has type "${sa.type}", expected "service_account"`);
  }
  for (const field of ['client_email', 'private_key']) {
    if (!sa[field]) throw new Error(`service-account-json has no ${field}`);
  }
  return sa;
}

function base64url(input) {
  return Buffer.from(input).toString('base64url');
}

export function signJwt(sa, { audience, scope = SCOPE, now = Math.floor(Date.now() / 1000), lifetime = 3600 } = {}) {
  const header = { alg: 'RS256', typ: 'JWT' };
  if (sa.private_key_id) header.kid = sa.private_key_id;
  const claims = { iss: sa.client_email, scope, aud: audience, iat: now, exp: now + lifetime };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  return `${unsigned}.${signer.sign(sa.private_key).toString('base64url')}`;
}

// Hands out a cached token and fetches a new one five minutes before it expires, so a
// long upload never runs into an expired token.
export class TokenSource {
  constructor(sa, { client, tokenUrl, onToken = () => {} }) {
    this.sa = sa;
    this.client = client;
    this.tokenUrl = tokenUrl || sa.token_uri || DEFAULT_TOKEN_URL;
    this.onToken = onToken;
    this.token = null;
    this.expiresAt = 0;
  }

  async get(signal) {
    if (this.token && Date.now() < this.expiresAt - 5 * 60 * 1000) return this.token;
    const assertion = signJwt(this.sa, { audience: this.tokenUrl });
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }).toString();
    const res = await this.client.request('POST', this.tokenUrl, {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal,
    });
    if (res.status !== 200) {
      throw new HttpError(`could not get an access token: ${errorMessage(res.status, res.body)}`, {
        status: res.status,
        body: res.body,
        retryable: isRetryableStatus(res.status),
      });
    }
    const json = JSON.parse(res.body);
    if (!json.access_token) throw new Error('token response has no access_token');
    this.token = json.access_token;
    this.onToken(this.token);
    this.expiresAt = Date.now() + (Number(json.expires_in) || 3600) * 1000;
    return this.token;
  }
}
