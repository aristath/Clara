import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { createClara } from '../src/application.js';

// A stand-in for the Go desktop bridge: same endpoints, scripted replies.
function fakeBridge() {
  const seen = { authorizations: [], users: [], connections: 0, wsAuthorizations: [] };
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    seen.authorizations.push(request.headers.authorization);
    if (url.pathname !== '/available' || request.method !== 'GET') { response.writeHead(404); response.end(); return; }
    seen.users.push(url.searchParams.get('user'));
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ available: url.searchParams.get('user') === 'owner' }));
  });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== '/ws' || request.headers.authorization !== 'Bearer controlled-bridge-token') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    seen.wsAuthorizations.push(request.headers.authorization);
    sockets.handleUpgrade(request, socket, head, client => {
      seen.connections++;
      client.on('message', data => client.send('4.echo,' + data.length + '.' + data.toString() + ';'));
      client.send('0.fixture-session-id;');
    });
  });
  return { server, seen, sockets };
}

async function startClara(t, desktop) {
  const root = await mkdtemp(join(tmpdir(), 'clara-desktop-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const peer = fileURLToPath(import.meta.resolve('clara-chat/test/fixture-rpc.js'));
  const app = await createClara({ dataRoot: root, piDefaultsDir: join(root, 'pi-global'), host: '127.0.0.1', tasks: { enabled: false }, desktop },
    { spawn: (binary, args, options) => spawn(process.execPath, [peer, ...args], { ...options, env: { ...options.env, PI_CODING_AGENT_DIR: options.cwd } }) });
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'owner', password: 'fixture-password' }) });
  const cookie = setup.headers.get('set-cookie').split(';')[0];
  return { app, base, cookie };
}

test('desktop availability is proxied with the bridge token and requires a signed-in account', async t => {
  const bridge = fakeBridge();
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  t.after(() => bridge.server.close());
  const { base, cookie } = await startClara(t, { bridgeUrl: `http://127.0.0.1:${bridge.server.address().port}`, token: 'controlled-bridge-token' });
  const denied = await fetch(base + '/api/desktop');
  assert.equal(denied.status, 401);
  const status = await fetch(base + '/api/desktop', { headers: { Cookie: cookie } });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { available: true });
  assert.deepEqual(bridge.seen.authorizations, ['Bearer controlled-bridge-token']);
  assert.deepEqual(bridge.seen.users, ['owner']);
});

test('an unconfigured desktop reports unavailable instead of failing', async t => {
  const { base, cookie } = await startClara(t, undefined);
  const status = await fetch(base + '/api/desktop', { headers: { Cookie: cookie } });
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { available: false });
});

test('the desktop websocket relays both directions with the verified account and rejects foreign origins', { timeout: 15000 }, async t => {
  const bridge = fakeBridge();
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  t.after(() => bridge.server.close());
  const { base, cookie } = await startClara(t, { bridgeUrl: `http://127.0.0.1:${bridge.server.address().port}`, token: 'controlled-bridge-token' });
  const anonymous = await new Promise((resolve, reject) => {
    const probe = new WebSocket(`ws://127.0.0.1:${new URL(base).port}/api/desktop/ws`, { headers: { Origin: base } });
    probe.on('unexpected-response', (request, response) => resolve(response.statusCode));
    probe.on('error', error => error.message.includes('401') ? resolve(401) : reject(error));
    probe.on('open', () => { probe.close(); resolve(0); });
  });
  assert.equal(anonymous, 401);
  const foreign = await new Promise((resolve, reject) => {
    const probe = new WebSocket(`ws://127.0.0.1:${new URL(base).port}/api/desktop/ws`, { headers: { Cookie: cookie, Origin: 'http://elsewhere.example' } });
    probe.on('unexpected-response', (request, response) => resolve(response.statusCode));
    probe.on('error', error => error.message.includes('403') ? resolve(403) : reject(error));
    probe.on('open', () => { probe.close(); resolve(0); });
  });
  assert.equal(foreign, 403);
  const client = new WebSocket(`ws://127.0.0.1:${new URL(base).port}/api/desktop/ws?user=someone-else&width=640&height=480`, { headers: { Cookie: cookie, Origin: base } });
  const received = [];
  client.on('message', data => received.push(data.toString()));
  const closed = new Promise(resolve => client.on('close', (code, reason) => resolve([code, reason])));
  await once(client, 'open');
  client.send('5.mouse,1.0,2.0;');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(received.includes('0.fixture-session-id;'));
  assert.ok(received.some(text => text.startsWith('4.echo,') && text.includes('mouse')));
  assert.equal(bridge.seen.connections, 1);
  assert.deepEqual(bridge.seen.wsAuthorizations, ['Bearer controlled-bridge-token']);
  client.close(1000, '');
  const [code] = await closed;
  assert.equal(code, 1000);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(bridge.sockets.clients.size, 0);
});
