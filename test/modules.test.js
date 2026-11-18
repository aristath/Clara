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
import { runtimeFactory } from '../src/worker.js';
import { pi } from '../src/pi.js';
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

test('administrator module activation controls native Pi tools despite personal package overrides', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-module-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const admin of [false, true]) for (const enabled of [false, true]) {
    const profiles = new Profiles({ dataRoot: root, regularPackages: ['pi-subconscious'], modules: { subconscious: { enabled } } });
    const context = await profiles.context({ id: `user_${admin}_${enabled}`, admin });
    const path = join(context.agentDir, 'settings.json');
    const settings = JSON.parse(await readFile(path, 'utf8'));
    settings.packages = enabled ? [] : [subconsciousPackage];
    settings.modules = { subconscious: { enabled: !enabled } };
    await writeFile(path, JSON.stringify(settings));
    const worker = JSON.parse(await readFile(context.workerConfig, 'utf8'));
    const factory = await runtimeFactory(worker);
    const { session } = await factory({ sessionManager: pi.SessionManager.inMemory(context.workspace) });
    try {
      assert.equal(session.getAllTools().some(tool => tool.name === 'subconscious_reflect'), enabled);
      await session.reload();
      assert.equal(session.getAllTools().some(tool => tool.name === 'subconscious_reflect'), enabled);
      assert.equal(context.innerLife.subconsciousPackage, subconsciousPackage);
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      await stopSubconscious(subconsciousClient(context));
    }
  }
});

test('disabling the module stops its coordinator and scheduled tasks while retaining private state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-disabled-module-'));
  const config = { dataRoot: root, host: '127.0.0.1', modules: { subconscious: { enabled: false } }, tasks: { enabled: true },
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
