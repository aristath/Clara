import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Profiles } from '../src/profiles.js';
import { runtimeFactory } from '../src/worker.js';
import { pi } from '../src/pi.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'clara-native-worker-'));
  const cleanup = [];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); await rm(root, { recursive: true, force: true }); });
  const defaults = join(root, 'defaults'); await mkdir(defaults);
  await writeFile(join(defaults, 'settings.json'), JSON.stringify({ defaultProvider: 'controlled', defaultModel: 'controlled' }));
  await writeFile(join(defaults, 'models.json'), JSON.stringify({ providers: { controlled: { api: 'openai-completions', baseUrl: 'https://controlled.invalid/v1', apiKey: 'controlled-fixture', models: [{ id: 'controlled', contextWindow: 32768, maxTokens: 4096 }] } } }));
  const profiles = new Profiles({ dataRoot: root, piDefaultsDir: defaults, defaultSoul: fileURLToPath(new URL('../defaults/SOUL.md', import.meta.url)) });
  const context = await profiles.context({ id: 'member', admin: false });
  return { root, profiles, context, cleanup };
}

test('the native RPC worker starts and reloads using its profile configuration without inference', { timeout: 10000 }, async t => {
  const { root, context, cleanup } = await fixture(t);
  const extension = join(root, 'theme-extension');
  await mkdir(extension);
  await writeFile(join(extension, 'package.json'), JSON.stringify({ name: 'controlled-theme-extension', type: 'module', pi: { extensions: ['./index.js'] } }));
  await writeFile(join(extension, 'index.js'), `export default pi => {
    pi.on('session_start', (_event, ctx) => ctx.ui.setStatus('theme-started', ctx.ui.theme.fg('accent', 'ready')));
  };`);
  const config = JSON.parse(await readFile(context.workerConfig, 'utf8'));
  config.regularPackages = [extension];
  await writeFile(context.workerConfig, JSON.stringify(config));
  const child = spawn(process.execPath, [context.workerPath, context.workerConfig], { cwd: context.workspace, stdio: ['pipe', 'pipe', 'pipe'] });
  let diagnostics = ''; child.stderr.on('data', data => { diagnostics += data; });
  const requests = new Map(); let serial = 0;
  const errors = [], themeStatuses = [];
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const event = JSON.parse(line);
    if (event.type === 'extension_error') errors.push(event);
    if (event.type === 'extension_ui_request' && event.statusKey === 'theme-started') themeStatuses.push(event);
    if (event.type !== 'response' || !requests.has(event.id)) return;
    const { resolve, reject, timer } = requests.get(event.id); clearTimeout(timer); requests.delete(event.id);
    if (event.success) resolve(event.data); else reject(new Error(event.error));
  });
  child.on('exit', code => { for (const request of requests.values()) { clearTimeout(request.timer); request.reject(new Error(`Worker exited ${code}: ${diagnostics}`)); } requests.clear(); });
  cleanup.push(async () => { lines.close(); if (child.exitCode === null) { const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited; } });
  const command = (type, data = {}) => new Promise((resolve, reject) => {
    const id = String(++serial), timer = setTimeout(() => reject(new Error(`RPC ${type} timed out: ${diagnostics}`)), 5000);
    requests.set(id, { resolve, reject, timer }); child.stdin.write(JSON.stringify({ id, type, ...data }) + '\n');
  });
  const state = await command('get_state');
  assert.equal(state.model.id, 'controlled');
  assert.deepEqual(errors, []);
  assert.equal(themeStatuses.length, 1, 'The themed extension must finish session_start.');
  const history = await command('get_entries'); assert.equal(history.entries.filter(entry => entry.type === 'message').length, 0);
  await command('prompt', { message: '/clara-web-reload' });
  assert.equal((await command('get_state')).model.id, 'controlled');
  assert.deepEqual(errors, []);
  assert.equal(themeStatuses.length, 2, 'The themed extension must finish session_start after reload.');
  assert.equal(diagnostics, '');
});

test('a user subconscious reuses the guarded native session factory and its own paused store', { timeout: 10000 }, async t => {
  const { context, cleanup } = await fixture(t);
  const moduleRoot = fileURLToPath(new URL('../packages/pi-subconscious/src/', import.meta.url));
  const { loadConfig } = await import(pathToFileURL(join(moduleRoot, 'config.js')));
  const { startService } = await import(pathToFileURL(join(moduleRoot, 'service.js')));
  const worker = JSON.parse(await readFile(context.workerConfig, 'utf8'));
  const document = JSON.parse(await readFile(worker.subconsciousConfig, 'utf8'));
  document.claraSubconscious.allowedTools = ['read', 'write', 'edit', 'ls'];
  await writeFile(worker.subconsciousConfig, JSON.stringify(document));
  const config = loadConfig(worker.subconsciousConfig, { agentDir: worker.agentDir, sessionFactoryModule: fileURLToPath(new URL('../src/worker.js', import.meta.url)) });
  const service = await startService(config);
  cleanup.push(() => service.close());
  assert.equal(service.coordinator.store.state.paused, true);
  const row = service.coordinator.store.reflect('Synthetic thought.', { file: join(context.workspace, 'source.jsonl'), sessionId: 'synthetic-source', callId: 'synthetic-call', context: [] }, 'synthetic-reflection');
  const session = await service.coordinator.sessions.open(row);
  assert.equal(session.getActiveToolNames().includes('bash'), false);
  assert.equal(session.sessionManager.getCwd(), context.workspace);
  assert.ok(session.sessionManager.getSessionFile().startsWith(join(context.workspace, 'subconscious')));
  await assert.rejects(session.executeBash('echo bypass'), /disabled/);
  assert.equal(session.getActiveToolNames().includes('write'), true);
  const write = session.getAllTools().find(tool => tool.name === 'write');
  assert.ok(write);
});

test('native model preferences survive a fresh worker runtime', async t => {
  const { context } = await fixture(t);
  const config = JSON.parse(await readFile(context.workerConfig, 'utf8'));
  const first = await (await runtimeFactory(config))({ sessionManager: pi.SessionManager.inMemory(config.workspace) });
  first.services.settingsManager.setDefaultModel('chosen-model');
  await first.services.settingsManager.flush();
  assert.equal(JSON.parse(await readFile(join(context.workspace, '.pi/settings.json'), 'utf8')).defaultModel, 'chosen-model');
  await first.session.dispose();
  const second = await (await runtimeFactory(config))({ sessionManager: pi.SessionManager.inMemory(config.workspace) });
  t.after(() => second.session.dispose());
  assert.equal(second.services.settingsManager.getDefaultModel(), 'chosen-model');
});
