// SPDX-License-Identifier: AGPL-3.0-only
// A small stand-in for the Play Developer API and Google's OAuth endpoint, enough for the
// action's flow. Behaviour per request is scripted through `hooks`.
import http from 'node:http';
import crypto from 'node:crypto';

export async function startFakePlay({ packageName = 'com.example.app' } = {}) {
  const state = {
    edits: new Map(),
    committed: [],
    deleted: [],
    validated: [],
    bundles: [],
    apks: [],
    tracks: { internal: [], alpha: [], beta: [], production: [] },
    sessions: new Map(),
    requests: [],
    trackBodies: [],
    deobfuscation: [],
    tokenRequests: [],
    nextEdit: 1,
    nextVersionCode: 100,
    hooks: {},
    hanging: new Set(),
    landFile: null,
  };

  const appPrefix = `/androidpublisher/v3/applications/${packageName}`;
  const uploadPrefix = `/upload/androidpublisher/v3/applications/${packageName}`;

  function send(res, status, body, headers = {}) {
    const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text), ...headers });
    res.end(text);
  }

  function playError(res, status, message) {
    send(res, status, { error: { code: status, message, status: 'FAILED_PRECONDITION' } });
  }

  function hang(res) {
    state.hanging.add(res);
  }

  function landFile(session) {
    if (session.pending) {
      session.chunks.push(session.pending);
      session.received = session.total;
      session.pending = null;
    }
    const data = Buffer.concat(session.chunks);
    const sha256 = crypto.createHash('sha256').update(data).digest('hex');
    const sha1 = crypto.createHash('sha1').update(data).digest('hex');
    const versionCode = state.nextVersionCode++;
    const entry = { versionCode, sha1, sha256, size: data.length };
    if (session.kind === 'bundles') state.bundles.push(entry);
    else state.apks.push(entry);
    session.done = { versionCode, sha1, sha256 };
    return session.done;
  }

  state.landFile = landFile;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://localhost');
      const p = url.pathname;
      state.requests.push({ method: req.method, path: p, query: url.search, headers: req.headers, size: body.length });

      if (p === '/token') {
        state.tokenRequests.push(new URLSearchParams(body.toString()));
        const hook = state.hooks.token?.();
        if (hook === 503) return playError(res, 503, 'backend unavailable');
        return send(res, 200, { access_token: 'ya29.fake-token-value', expires_in: 3600, token_type: 'Bearer' });
      }
      if (req.headers.authorization !== 'Bearer ya29.fake-token-value') return playError(res, 401, 'no auth');

      if (p.startsWith('/session/')) {
        const session = state.sessions.get(p.slice('/session/'.length));
        if (!session) return playError(res, 404, 'no such session');
        const range = req.headers['content-range'] || '';
        const rangeHeader = () => (session.received > 0 ? { Range: `bytes=0-${session.received - 1}` } : {});
        let m = /^bytes \*\/(\d+)$/.exec(range);
        if (m) {
          session.queries += 1;
          const hook = state.hooks.query?.(session);
          if (hook === 'hang') return hang(res);
          if (session.done) return send(res, 200, session.done);
          return send(res, 308, '', rangeHeader());
        }
        m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
        if (!m) return playError(res, 400, `bad Content-Range "${range}"`);
        const [start, end, total] = m.slice(1).map(Number);
        if (total !== session.total) return playError(res, 400, 'total changed');
        if (start !== session.received) return playError(res, 400, `expected offset ${session.received}, got ${start}`);
        if (body.length !== end - start + 1) return playError(res, 400, 'length mismatch');
        const final = end + 1 === total;
        if (!final && body.length % (256 * 1024) !== 0) return playError(res, 400, 'chunk not a multiple of 256 KiB');
        session.puts += 1;
        const hook = state.hooks.chunk?.({ session, start, end, final, attempt: session.puts }) || 'ok';
        if (hook === 'stall') {
          // Keeps the first 256 KiB of the chunk, then never answers.
          const keep = Math.min(body.length, 256 * 1024);
          session.chunks.push(body.subarray(0, keep));
          session.received += keep;
          return hang(res);
        }
        if (hook === 'expire') {
          state.sessions.delete(session.id);
          return playError(res, 404, 'upload session not found');
        }
        if (hook === 503 || hook === 500 || hook === 429) {
          return playError(res, hook, hook === 429 ? 'rate limited' : 'backend error');
        }
        if (hook === 'take-and-hang') {
          // What Play does with a big bundle: it holds the last chunk unanswered while it
          // processes the file, and the status query reports the bytes before it.
          if (session.pending) session.restarts = (session.restarts || 0) + 1;
          session.pending = body;
          return hang(res);
        }
        session.chunks.push(body);
        session.received = end + 1;
        if (hook === 'land-and-hang') {
          landFile(session);
          return hang(res);
        }
        if (final) return send(res, 200, landFile(session));
        return send(res, 308, '', rangeHeader());
      }

      if (p.startsWith(uploadPrefix)) {
        const rest = p.slice(uploadPrefix.length);
        let m = /^\/edits\/([^/]+)\/(bundles|apks)$/.exec(rest);
        if (m && req.method === 'POST' && url.searchParams.get('uploadType') === 'resumable') {
          if (!state.edits.has(m[1])) return playError(res, 404, 'edit not found');
          const hook = state.hooks.init?.();
          if (hook === 503) return playError(res, 503, 'try later');
          const id = crypto.randomUUID();
          state.sessions.set(id, {
            id, kind: m[2], total: Number(req.headers['x-upload-content-length']), contentType: req.headers['x-upload-content-type'],
            received: 0, chunks: [], puts: 0, queries: 0, done: null,
          });
          return send(res, 200, '', { Location: `http://127.0.0.1:${server.address().port}/session/${id}` });
        }
        m = /^\/edits\/([^/]+)\/apks\/(\d+)\/deobfuscationFiles\/(\w+)$/.exec(rest);
        if (m && req.method === 'POST') {
          state.deobfuscation.push({ editId: m[1], versionCode: Number(m[2]), type: m[3], size: body.length });
          return send(res, 200, { deobfuscationFile: { symbolType: m[3] } });
        }
        return playError(res, 404, `no route ${req.method} ${p}`);
      }

      if (!p.startsWith(appPrefix)) return playError(res, 404, `unknown app in ${p}`);
      const rest = p.slice(appPrefix.length);
      if (rest === '/edits' && req.method === 'POST') {
        const id = `edit-${state.nextEdit++}`;
        state.edits.set(id, { id, tracks: {} });
        return send(res, 200, { id, expiryTimeSeconds: '9999999999' });
      }
      let m = /^\/edits\/([^/:]+)(?::(validate|commit))?$/.exec(rest);
      if (m) {
        const edit = state.edits.get(m[1]);
        if (!edit) return playError(res, 404, 'This Edit has been deleted.');
        if (req.method === 'DELETE' && !m[2]) {
          state.edits.delete(m[1]);
          state.deleted.push(m[1]);
          return send(res, 204);
        }
        if (m[2] === 'validate') {
          state.validated.push(m[1]);
          return send(res, 200, { id: m[1] });
        }
        if (m[2] === 'commit') {
          const hook = state.hooks.commit?.(edit);
          if (hook === 'not-ready') {
            return send(res, 400, { error: { code: 400, message: 'Some of the Android App Bundle uploads are not completed yet.', status: 'INVALID_ARGUMENT' } });
          }
          for (const [track, releases] of Object.entries(edit.tracks)) state.tracks[track] = releases;
          state.edits.delete(m[1]);
          state.committed.push({ id: m[1], query: url.search });
          if (hook === 'commit-and-hang') return hang(res);
          return send(res, 200, { id: m[1] });
        }
      }
      m = /^\/edits\/([^/]+)\/(bundles|apks)$/.exec(rest);
      if (m && req.method === 'GET') {
        if (!state.edits.has(m[1])) return playError(res, 404, 'edit not found');
        if (m[2] === 'bundles') return send(res, 200, { kind: 'androidpublisher#bundlesListResponse', bundles: state.bundles.map(({ size, ...b }) => b) });
        return send(res, 200, { apks: state.apks.map((a) => ({ versionCode: a.versionCode, binary: { sha1: a.sha1, sha256: a.sha256 } })) });
      }
      m = /^\/edits\/([^/]+)\/tracks\/([^/]+)$/.exec(rest);
      if (m) {
        const edit = state.edits.get(m[1]);
        if (!edit) return playError(res, 404, 'edit not found');
        const track = decodeURIComponent(m[2]);
        if (!(track in state.tracks)) return playError(res, 404, `Track not found: ${track}`);
        if (req.method === 'GET') return send(res, 200, { track, releases: edit.tracks[track] || state.tracks[track] });
        if (req.method === 'PUT') {
          const parsed = JSON.parse(body.toString());
          state.trackBodies.push(parsed);
          edit.tracks[track] = parsed.releases;
          return send(res, 200, parsed);
        }
      }
      return playError(res, 404, `no route ${req.method} ${p}`);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    state,
    base,
    tokenUrl: `${base}/token`,
    close: () => new Promise((resolve) => {
      for (const res of state.hanging) res.destroy();
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
