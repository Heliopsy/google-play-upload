// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { backoffDelay, createClient, errorMessage, retryAfterMs } from '../src/http.js';

test('backoff grows exponentially with jitter and a cap', () => {
  assert.equal(backoffDelay(0, { baseMs: 1000, random: () => 1 }), 1000);
  assert.equal(backoffDelay(0, { baseMs: 1000, random: () => 0 }), 500);
  assert.equal(backoffDelay(3, { baseMs: 1000, random: () => 1 }), 8000);
  assert.equal(backoffDelay(20, { baseMs: 1000, capMs: 60000, random: () => 1 }), 60000);
});

test('Retry-After in seconds', () => {
  assert.equal(retryAfterMs({ 'retry-after': '3' }), 3000);
  assert.equal(retryAfterMs({}), 0);
});

test("Play's error message is what gets reported", () => {
  const body = JSON.stringify({ error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' } });
  assert.equal(errorMessage(403, body), 'The caller does not have permission (HTTP 403, PERMISSION_DENIED)');
  assert.equal(errorMessage(502, '<html>bad gateway</html>'), 'HTTP 502: <html>bad gateway</html>');
});

test('ip-family ipv4 connects over IPv4 and says so', async () => {
  const server = http.createServer((req, res) => res.end('hi'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const lines = [];
  const client = createClient({ ipFamily: 'ipv4', log: (l) => lines.push(l) });
  try {
    const res = await client.request('GET', `http://localhost:${server.address().port}/`);
    assert.equal(res.body, 'hi');
    assert.match(lines[0], /at 127\.0\.0\.1 \(IPv4\)/);
  } finally {
    client.close();
    server.close();
  }
});

test('a request that gets no answer is aborted by its signal', async () => {
  const server = http.createServer(() => {});
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const client = createClient();
  try {
    await assert.rejects(
      client.request('PUT', `http://127.0.0.1:${server.address().port}/`, { body: 'x', signal: AbortSignal.timeout(100) }),
      { name: 'TimeoutError' },
    );
  } finally {
    client.close();
    server.closeAllConnections();
    server.close();
  }
});
