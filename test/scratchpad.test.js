import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';
import { createClara } from '../src/application.js';

test('scratchpad tab manages the signed-in user’s notes, retains failed drafts and blocks foreign access', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-scratchpad-'));
  const peer = fileURLToPath(import.meta.resolve('clara-chat/test/fixture-rpc.js'));
  const app = await createClara({ dataRoot: root, piDefaultsDir: join(root, 'pi-global'), host: '127.0.0.1', tasks: { enabled: false }, modules: { scratchpad: { enabled: true } } },
    { spawn: (binary, args, options) => spawn(process.execPath, [peer, ...args], { ...options, env: { ...options.env, PI_CODING_AGENT_DIR: options.cwd } }) });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  async function api(path, method = 'GET', value, cookie = owner, origin = base) {
    const response = await fetch(base + path, { method, headers: { Cookie: cookie, Origin: origin, ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: value === undefined ? undefined : JSON.stringify(value) });
    return { response, value: response.headers.get('content-type')?.includes('application/json') ? await response.json() : await response.text() };
  }
  let owner = '';
  owner = (await api('/api/auth/setup', 'POST', { id: 'owner', password: 'controlled password' })).response.headers.get('set-cookie').split(';')[0];
  await api('/api/accounts', 'POST', { id: 'member', password: 'member password' });
  const member = (await api('/api/auth/login', 'POST', { id: 'member', password: 'member password' }, '')).response.headers.get('set-cookie').split(';')[0];
  const path = '/inner-life/scratchpad';
  assert.equal((await api(path, 'GET', undefined, '')).response.status, 401);
  assert.equal((await api(path, 'POST', { action: 'create', content: 'blocked' }, owner, 'http://foreign.invalid')).response.status, 403);
  await api(path, 'POST', { action: 'create', content: 'Member private note' }, member);
  assert.deepEqual((await api(path)).value.notes, []);

  const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await context.addInitScript(() => { window.confirm = () => false; });
  const [name, value] = owner.split('='); await context.addCookies([{ name, value, url: base }]);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message)); page.on('dialog', dialog => dialog.accept());
  await page.goto(base + '/#inner-life/scratchpad');
  await page.getByRole('tab', { name: 'Scratchpad', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('#scratchpad-summary').textContent === '0 notes');
  assert.equal(await page.getByRole('tab').count(), 3);
  await page.getByRole('button', { name: '+ New note', exact: true }).click();
  await page.getByLabel('Note', { exact: true }).fill('   ');
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  await page.getByText('Enter note content.', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Note', { exact: true }).inputValue(), '   ');
  const content = '<script>window.noteExecuted=true</script>\nA note with ελληνικά';
  await page.getByLabel('Note', { exact: true }).fill(content);
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  await page.locator('.scratchpad-note').waitFor();
  await page.locator('.scratchpad-note').getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByLabel('Note', { exact: true }).fill(content + '\nEdited');
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.scratchpad-note p')?.textContent.endsWith('Edited'));
  const saved = JSON.parse(await readFile(join(root, 'users/owner/.scratchpad.json'), 'utf8'));
  assert.equal(saved.last_id, 1); assert.deepEqual(saved.notes, [{ id: 1, content: content + '\nEdited' }]);
  assert.equal((await api(path, 'GET', undefined, member)).value.notes[0].content, 'Member private note');
  assert.equal(await page.evaluate(() => window.noteExecuted), undefined);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await page.getByRole('tab', { name: 'Scratchpad', exact: true }).focus(); await page.keyboard.press('ArrowLeft');
  await page.waitForURL(base + '/#inner-life/subconscious');
  await page.keyboard.press('ArrowRight'); await page.waitForURL(base + '/#inner-life/scratchpad');
  await page.locator('.scratchpad-note').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog', { name: 'Delete scratchpad note?' }).getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal((await api(path)).value.notes.length, 1);
  await page.locator('.scratchpad-note').getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('dialog', { name: 'Delete scratchpad note?' }).getByRole('button', { name: 'Delete note', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#scratchpad-summary').textContent === '0 notes');
  assert.equal((await api(path, 'POST', { action: 'edit', id: 1, content: 'deleted' })).response.status, 404);
  assert.deepEqual(errors, []);
  await unlink(join(root, 'users/owner/.scratchpad.json'));
  await symlink(join(root, 'users/member/.scratchpad.json'), join(root, 'users/owner/.scratchpad.json'));
  assert.equal((await api(path)).response.status, 403);
  assert.equal((await api(path, 'POST', { action: 'delete', id: 1 })).response.status, 403);
});
