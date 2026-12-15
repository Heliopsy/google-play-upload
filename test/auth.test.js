// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { parseServiceAccount, signJwt, TokenSource, SCOPE } from '../src/auth.js';
import { createClient } from '../src/http.js';
import { startFakePlay } from './fake-play.js';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const sa = { type: 'service_account', client_email: 'ci@example.iam.gserviceaccount.com', private_key: pem, private_key_id: 'abc123' };

function decode(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString());
}

test('signs an RS256 JWT that verifies with the public key', () => {
  const jwt = signJwt(sa, { audience: 'https://oauth2.googleapis.com/token', now: 1700000000 });
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(decode(h), { alg: 'RS256', typ: 'JWT', kid: 'abc123' });
  assert.deepEqual(decode(c), {
    iss: sa.client_email, scope: SCOPE, aud: 'https://oauth2.googleapis.com/token', iat: 1700000000, exp: 1700003600,
  });
  const ok = crypto.createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(s, 'base64url'));
  assert.ok(ok);
});

test('exchanges the JWT for a token and caches it', async () => {
  const fake = await startFakePlay();
  const client = createClient();
  try {
    const tokens = new TokenSource(sa, { client, tokenUrl: fake.tokenUrl });
    assert.equal(await tokens.get(), 'ya29.fake-token-value');
    assert.equal(await tokens.get(), 'ya29.fake-token-value');
    assert.equal(fake.state.tokenRequests.length, 1);
    const form = fake.state.tokenRequests[0];
    assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    assert.equal(decode(form.get('assertion').split('.')[1]).aud, fake.tokenUrl);
  } finally {
    client.close();
    await fake.close();
  }
});

test('service account checks', () => {
  assert.throws(() => parseServiceAccount('not json'), /not valid JSON/);
  assert.throws(() => parseServiceAccount('{"type":"authorized_user"}'), /expected "service_account"/);
  assert.throws(() => parseServiceAccount('{"client_email":"a@b"}'), /no private_key/);
});
