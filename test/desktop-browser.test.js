import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { WebSocketServer } from 'ws';
import { createClara } from '../src/application.js';

const instruction = (...elements) => elements.map(element => `${[...element].length}.${element}`).join(',') + ';';

// A scripted desktop bridge: enough Guacamole protocol for the pinned browser client.
function fakeBridge() {
  const sockets = new WebSocketServer({ noServer: true });
  const state = { connections: 0, inbound: [], queries: [] };
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== '/available') { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ available: url.searchParams.get('user') === 'owner' }));
  });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname !== '/ws' || request.headers.authorization !== 'Bearer controlled-bridge-token') {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return;
    }
    state.queries.push(url.search);
    sockets.handleUpgrade(request, socket, head, client => {
      state.connections++;
      client.on('message', data => state.inbound.push(data.toString()));
      client.on('close', () => {});
      // The relay marks the session ready and syncs; the client is then CONNECTED.
      client.send(instruction('', 'fixture-session-id'));
      client.send(instruction('sync', String(Date.now())));
      client.send(instruction('clipboard', '1', 'text/plain') + instruction('blob', '1', Buffer.from('hello desktop').toString('base64')) + instruction('end', '1'));
    });
  });
  return { server, sockets, state };
}

test('the header Desktop link opens a live remote view that never auto-connects and hands over the clipboard', { timeout: 30000 }, async t => {
  const bridge = fakeBridge();
  bridge.server.listen(0, '127.0.0.1'); await once(bridge.server, 'listening');
  t.after(() => { bridge.sockets.clients.forEach(client => client.terminate()); return new Promise(resolve => bridge.server.close(resolve)); });
  const root = await mkdtemp(join(tmpdir(), 'clara-desktop-browser-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const peer = fileURLToPath(import.meta.resolve('clara-chat/test/fixture-rpc.js'));
  const app = await createClara({ dataRoot: root, piDefaultsDir: join(root, 'pi-global'), host: '127.0.0.1', tasks: { enabled: false },
      desktop: { bridgeUrl: `http://127.0.0.1:${bridge.server.address().port}`, token: 'controlled-bridge-token' } },
    { spawn: (binary, args, options) => spawn(process.execPath, [peer, ...args], { ...options, env: { ...options.env, PI_CODING_AGENT_DIR: options.cwd } }) });
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const setup = await fetch(base + '/api/auth/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'owner', password: 'controlled password' }) });
  const [name, value] = setup.headers.get('set-cookie').split(';')[0].split('=');
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.addCookies([{ name, value, url: base }]);
  const page = await context.newPage(); page.setDefaultTimeout(10000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base + '/');
  const desktopLink = page.getByRole('button', { name: 'Desktop', exact: true });
  await desktopLink.waitFor();
  // Connections never start automatically: opening the view stays idle.
  await desktopLink.click();
  await page.locator('#desktop:not([hidden])').waitFor();
  assert.equal(await page.locator('#conversation').isHidden(), true);
  await page.waitForTimeout(300);
  assert.equal(bridge.state.connections, 0);
  assert.match(await page.locator('#desktop-status').textContent(), /Disconnected/);
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.locator('#desktop-status').getByText('Connected').waitFor();
  assert.equal(bridge.state.connections, 1);
  assert.match(bridge.state.queries[0], /width=\d+&height=\d+/);
  // Clipboard received from the desktop and sent back to it.
  await page.getByRole('button', { name: 'Clipboard', exact: true }).click();
  await page.locator('#desktop-clipboard-dialog[open]').waitFor();
  assert.equal(await page.locator('#desktop-clipboard-received').inputValue(), 'hello desktop');
  await page.locator('#desktop-clipboard-send').fill('sent from browser');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.locator('#desktop-clipboard-hint').getByText('Sent.').waitFor();
  await page.waitForTimeout(300);
  const sent = bridge.state.inbound.join('');
  assert.match(sent, /text\/plain/);
  assert.ok(sent.includes(Buffer.from('sent from browser').toString('base64')), 'browser clipboard text never reached the bridge');
  // Leaving the page disconnects without closing the remote session elsewhere.
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Back to chat', exact: true }).click();
  await page.locator('#conversation:not([hidden])').waitFor();
  await page.waitForTimeout(300);
  assert.equal(bridge.sockets.clients.size, 0);
  assert.deepEqual(errors, []);
});
