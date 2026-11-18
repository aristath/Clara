import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClara } from '../src/application.js';

test('audio editor uses the administrator session for pages, uploads and range playback', async t => {
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    calls++;
    assert.equal(req.headers.authorization, 'Bearer private-fixture-token');
    assert.equal(req.headers.cookie, undefined);
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html');
      res.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'");
      res.end('<html><head></head><body>Audio editor</body></html>');
    } else if (req.method === 'POST') {
      let bytes = 0;
      for await (const chunk of req) bytes += chunk.length;
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ bytes }));
    } else {
      assert.equal(req.headers.range, 'bytes=0-3');
      res.writeHead(206, { 'Content-Type': 'audio/wav', 'Content-Range': 'bytes 0-3/100', 'Content-Length': 4 }); res.end('RIFF');
    }
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const root = await mkdtemp(join(tmpdir(), 'clara-audio-editor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'defaults'));
  await writeFile(join(root, 'defaults/settings.json'), JSON.stringify({ claraAudio: { baseUrl: `http://127.0.0.1:${upstream.address().port}`, token: 'private-fixture-token' } }));
  const app = await createClara({ dataRoot: root, piDefaultsDir: join(root, 'defaults'), tasks: { enabled: false }, host: '127.0.0.1' });
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = (path, value, cookie) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: JSON.stringify(value) });
  const setup = await post('/api/auth/setup', { id: 'owner', password: 'fixture-password' });
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base + '/services/audio/', { redirect: 'manual' })).status, 303);
  const page = await fetch(base + '/services/audio/', { headers: { cookie } });
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.match(html, /<base href="\/services\/audio\/">/);
  assert.match(html, /name="audio-login" content="\/login"/);
  assert.doesNotMatch(html, /private-fixture-token/);
  assert.match(page.headers.get('content-security-policy'), /base-uri 'self'/);
  assert.doesNotMatch(page.headers.get('set-cookie'), /audio_session/);
  const upload = await fetch(base + '/services/audio/api/assets/upload', { method: 'POST', headers: { cookie, 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(2 * 1024 * 1024) });
  assert.equal((await upload.json()).bytes, 2 * 1024 * 1024);
  const playback = await fetch(base + '/services/audio/api/jobs/test/output', { headers: { cookie, Range: 'bytes=0-3' } });
  assert.equal(playback.status, 206); assert.equal(await playback.text(), 'RIFF');
  assert.equal(playback.headers.get('content-range'), 'bytes 0-3/100');
  await post('/api/accounts', { id: 'member', password: 'member-password' }, cookie);
  const login = await post('/api/auth/login', { id: 'member', password: 'member-password' });
  const memberCookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base + '/services/audio/api/settings', { headers: { cookie: memberCookie } })).status, 403);
  assert.equal((await fetch(base + '/services/audio/api/session', { method: 'DELETE', headers: { cookie } })).status, 405);
  await post('/api/auth/logout', {}, cookie);
  assert.equal((await fetch(base + '/services/audio/api/settings', { headers: { cookie } })).status, 401);
  assert.equal(calls, 3, 'Rejected requests must not reach the audio service');
});
