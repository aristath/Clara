import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Profiles } from '../src/profiles.js';
import { createClara } from '../src/application.js';
import { Accounts } from '../src/accounts.js';
import { modulePackages, modulePaths, subconsciousPackage, subconsciousClient, stopSubconscious } from '../src/modules.js';
import { startService } from '../packages/pi-subconscious/src/service.js';

test('bundled switches preserve third-party packages and administrator-controlled regular-account access', () => {
  const thirdParty = { source: 'npm:controlled-package', extensions: [] };
  const personal = [...Object.values(modulePaths), thirdParty];
  assert.deepEqual(modulePackages(personal, { admin: true }), [thirdParty]);
  const modules = Object.fromEntries(Object.keys(modulePaths).map(key => [key, { enabled: true }]));
  assert.deepEqual(modulePackages(personal, { admin: true, modules }), [thirdParty, ...Object.values(modulePaths)]);
  const regular = modulePackages(personal, { admin: false, modules, regularPackages: ['pi-presence', 'pi-subconscious'] });
  assert.deepEqual(regular, [thirdParty, modulePaths.presence, modulePaths.subconscious]);
});

test('disabling the module stops its coordinator and scheduled tasks while retaining private state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-disabled-module-'));
  const config = { dataRoot: root, piDefaultsDir: join(root, 'pi-global'), host: '127.0.0.1', modules: { subconscious: { enabled: false } }, tasks: { enabled: true },
    defaultSoul: fileURLToPath(new URL('../defaults/SOUL.md', import.meta.url)) };
  const accounts = new Accounts(root);
  await accounts.initialize();
  const owner = await accounts.create({ id: 'owner', password: 'controlled password' });
  const context = await new Profiles(config).context(owner.user);
  const client = subconsciousClient(context);
  const coordinator = await startService(client.config);
  const retained = coordinator.coordinator.store.reflect('A retained private thought.', {
    file: join(context.workspace, 'source.jsonl'), sessionId: 'controlled-source', callId: 'controlled-call', context: [],
  }, 'controlled-reflection');
  const app = await createClara(config);
  t.after(async () => { await app.close(); await coordinator.close(); await rm(root, { recursive: true, force: true }); });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const deadline = Date.now() + 5000;
  while (existsSync(client.config.socketPath) && Date.now() < deadline) await delay(10);
  assert.equal(existsSync(client.config.socketPath), false, 'disabled module coordinator is still running');
  assert.equal(app.tasks, undefined, 'disabled module started the shared task runner');
  assert.equal(coordinator.coordinator.store.state.paused, true);
  assert.equal(coordinator.coordinator.store.list()[0].id, retained.id);
  const response = await fetch(`http://127.0.0.1:${app.server.address().port}/inner-life/subconscious`, {
    headers: { Cookie: `clara_session=${owner.token}` },
  });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /module is disabled/);
});

test('the app hosts reflections and scheduled tasks on the same foreground gate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-shared-background-'));
  const config = { dataRoot: root, piDefaultsDir: join(root, 'pi-global'), host: '127.0.0.1',
    modules: { subconscious: { enabled: true } }, defaultSoul: fileURLToPath(new URL('../defaults/SOUL.md', import.meta.url)) };
  const accounts = new Accounts(root); await accounts.initialize();
  const owner = await accounts.create({ id: 'owner', password: 'controlled password' });
  const context = await new Profiles(config).context(owner.user), client = subconsciousClient(context);
  const previous = await startService(client.config, { schedule: false });
  previous.coordinator.gate.update('ssh-chat', { pid: process.pid, busy: true });
  const before = JSON.parse(await readFile(join(client.config.dataDir, 'service.lock/owner.json'), 'utf8'));
  const app = await createClara(config);
  t.after(async () => { await app.close(); await previous.close(); await rm(root, { recursive: true, force: true }); });
  app.server.listen(0, '127.0.0.1'); await once(app.server, 'listening');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const lock = await readFile(join(client.config.dataDir, 'service.lock/owner.json'), 'utf8').then(JSON.parse).catch(() => ({}));
    if (lock.token && lock.token !== before.token && existsSync(client.config.socketPath)) break;
    await delay(10);
  }
  const lock = JSON.parse(await readFile(join(client.config.dataDir, 'service.lock/owner.json'), 'utf8'));
  assert.equal(lock.pid, process.pid, 'the app started a separate coordinator process');
  app.tasks.gate.update('controlled-chat', { pid: process.pid, busy: true });
  const status = await client.call('status');
  assert.ok(status.clients.some(row => row.id === 'controlled-chat' && row.busy));
  assert.ok(status.clients.some(row => row.id === 'ssh-chat' && row.busy), 'ownership handoff lost an active SSH chat');
  await writeFile(join(context.workspace, 'tasks/manual.js'), '/**\n * @every 6 months\n * @mode deterministic\n */\nexport default () => {};');
  const queued = await client.call('task.enqueue', { task: 'manual.js', key: 'controlled-task-request' });
  assert.equal(queued.status, 'queued');
  assert.equal(app.tasks.state(context.workspace).value.requests[queued.id].name, 'manual.js');
  await assert.rejects(client.call('task.enqueue', { task: '../other/tasks/manual.js', key: 'bad-task-request' }), /filename/);
  const global = JSON.parse(await readFile(join(config.piDefaultsDir, 'settings.json'), 'utf8'));
  assert.ok(Array.isArray(global.subconscious.allowedTools), 'the shared private toolset is seeded once globally');
  app.tasks.gate.remove('controlled-chat'); app.tasks.gate.remove('ssh-chat');
});
