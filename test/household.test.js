import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { chromium } from 'playwright-core';
import { createClara } from '../src/application.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'clara-household-'));
  const wirePeer = fileURLToPath(import.meta.resolve('clara-chat/test/fixture-rpc.js'));
  const controlledSpawn = (binary, args, options) => spawn(binary, [wirePeer, ...args.slice(2)], {
    ...options, env: { ...options.env, PI_CODING_AGENT_DIR: options.cwd },
  });
  const app = await createClara({ dataRoot: root, host: '127.0.0.1', tasks: { enabled: false } }, { spawn: controlledSpawn });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  return { root, app, base };
}
async function api(base, cookie, path, method = 'GET', value) {
  const response = await fetch(base + path, { method, redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...(value !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(value !== undefined ? { body: JSON.stringify(value) } : {}) });
  const text = await response.text();
  return { status: response.status, cookie: response.headers.get('set-cookie')?.split(';')[0], body: text ? JSON.parse(text) : undefined };
}
function view(base, cookie) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/chat', { headers: { Cookie: cookie, Origin: base } });
    const timeout = setTimeout(() => { socket.terminate(); reject(new Error('Controlled Pi did not connect')); }, 5000);
    socket.on('message', data => {
      const message = JSON.parse(data.toString());
      if (message.type === 'snapshot' && message.state.connected) { clearTimeout(timeout); resolve(socket); }
      else if (message.type === 'error') { clearTimeout(timeout); socket.terminate(); reject(new Error(message.message)); }
    });
    socket.on('error', error => { clearTimeout(timeout); reject(error); });
  });
}

test('HTTP and WebSocket ownership follows authentication, including revocation', { timeout: 15000 }, async t => {
  const { base } = await fixture(t);
  const initial = await api(base, '', '/api/auth/setup', 'POST', { id: 'owner', password: 'controlled password' });
  assert.equal(initial.status, 201);
  const owner = initial.cookie;
  assert.equal((await api(base, owner, '/api/accounts', 'POST', { id: 'member', password: 'member password' })).status, 201);
  const member = (await api(base, '', '/api/auth/login', 'POST', { id: 'member', password: 'member password' })).cookie;
  assert.equal((await api(base, member, '/api/accounts')).status, 403);
  assert.equal((await api(base, '', '/sessions')).status, 401);
  const ownerSocket = await view(base, owner), memberSocket = await view(base, member);
  t.after(() => { ownerSocket.terminate(); memberSocket.terminate(); });
  const own = await api(base, owner, '/sessions'), other = await api(base, member, '/sessions');
  assert.equal(own.body.sessions.length, 1); assert.equal(other.body.sessions.length, 1);
  assert.notEqual(own.body.sessions[0].key, other.body.sessions[0].key);
  const foreign = await api(base, owner, '/tree?chat=' + other.body.sessions[0].key);
  assert.notEqual(foreign.status, 200);
  const revoked = once(memberSocket, 'close');
  assert.equal((await api(base, owner, '/api/accounts/member', 'PATCH', { revoke: true })).status, 200);
  assert.equal((await revoked)[0], 4401);
  assert.equal((await api(base, member, '/sessions')).status, 401);
  assert.equal((await api(base, owner, '/api/auth/status')).body.user.id, 'owner');
});

test('setup, account editing and switching users work in the browser without leaking drafts', { timeout: 20000 }, async t => {
  const { base } = await fixture(t);
  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(base);
  await page.getByRole('heading', { name: 'Create administrator account' }).waitFor();
  await page.screenshot({ path: '/tmp/clara-household-setup.png' });
  await page.getByLabel('Username', { exact: true }).fill('owner');
  await page.getByLabel('Password', { exact: true }).fill('controlled password');
  await page.getByRole('button', { name: 'Create administrator account' }).click();
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === 'Connected');
  await page.locator('#draft').fill('A private unsent draft');
  await page.goto(base + '/account');
  await page.getByLabel('SOUL document').waitFor();
  await page.waitForFunction(() => document.querySelector('#soul-text')?.value.includes('A living document'));
  assert.match(await page.getByLabel('SOUL document').inputValue(), /A living document/);
  await page.getByLabel('SOUL document').fill('A personally edited SOUL');
  await page.getByRole('button', { name: 'Save SOUL', exact: true }).click();
  await page.getByText('SOUL saved.', { exact: true }).waitFor();
  await page.getByLabel('Username', { exact: true }).fill('member');
  await page.getByLabel('Initial password', { exact: true }).fill('member password');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await page.getByText('Account created.', { exact: true }).waitFor();
  await page.screenshot({ path: '/tmp/clara-household-account.png' });
  await page.getByRole('button', { name: 'Log out of this device' }).click();
  await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
  await page.getByLabel('Username', { exact: true }).fill('member');
  await page.getByLabel('Password', { exact: true }).fill('member password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === 'Connected');
  assert.equal(await page.locator('#draft').inputValue(), '');
  await page.goto(base + '/account');
  await page.waitForFunction(() => document.querySelector('#soul-text')?.value.includes('A living document'));
  assert.match(await page.getByLabel('SOUL document').inputValue(), /A living document/);
  assert.equal(await page.locator('#administration').isVisible(), false);
  assert.deepEqual(errors, []);
});
