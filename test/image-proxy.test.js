import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClara } from '../src/application.js';
import { image } from '../apps/clara-chat/test/image.js';

test('generated image and video links open without login, including HEAD and ranged playback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-image-proxy-'));
  const bytes = Buffer.from(image, 'base64'), calls = [];
  const upstream = createServer((req, res) => {
    calls.push({ path: req.url, authorization: req.headers.authorization, range: req.headers.range });
    if (req.headers.authorization !== 'Bearer controlled-server-token') { res.writeHead(401); res.end(); return; }
    if (req.url === '/api/jobs/missing/image') { res.writeHead(404); res.end(); return; }
    const ranged = req.headers.range === 'bytes=0-7', body = ranged ? bytes.subarray(0, 8) : bytes;
    res.writeHead(ranged ? 206 : 200, { 'Content-Type': req.url.endsWith('/video') ? 'video/mp4' : 'image/png',
      'Content-Length': body.length, 'Accept-Ranges': 'bytes', ...(ranged ? { 'Content-Range': `bytes 0-7/${bytes.length}` } : {}) });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  const app = await createClara({ dataRoot: root, piDefaultsDir: join(root, 'pi-global'), host: '127.0.0.1', tasks: { enabled: false },
    imageWorkbench: { baseUrl: `http://127.0.0.1:${upstream.address().port}/`, adminToken: 'controlled-server-token' } });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await new Promise(resolve => upstream.close(resolve)); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  for (const kind of ['image', 'video']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(`${base}/services/images/jobs/pi_existing/${kind}`, { method, headers: { Cookie: 'clara_session=expired' } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), kind === 'image' ? 'image/png' : 'video/mp4');
      assert.equal(response.headers.get('set-cookie'), null);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), method === 'HEAD' ? Buffer.alloc(0) : bytes);
    }
  }
  const range = await fetch(base + '/services/images/jobs/pi_existing/video', { headers: { Range: 'bytes=0-7' } });
  assert.equal(range.status, 206); assert.equal(range.headers.get('content-range'), `bytes 0-7/${bytes.length}`);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(0, 8));
  assert.equal(calls.at(-1).range, 'bytes=0-7');
  assert.equal((await fetch(base + '/services/images/jobs/missing/image')).status, 404);
  for (const [method, path] of [['GET', '/services/images/jobs/pi_existing'], ['DELETE', '/services/images/jobs/pi_existing/image'], ['GET', '/api/media'], ['GET', '/api/settings/tools?user=owner']]) {
    assert.equal((await fetch(base + path, { method })).status, 401);
  }
});
