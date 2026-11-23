import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { PiProcess } from '../packages/pi-subconscious/src/rpc.js';
import { piRequest } from '../packages/pi-subconscious/src/native.js';
import { Profiles } from '../src/profiles.js';
import { runTask } from '../packages/pi-subconscious/src/task-runner.js';
import { loadConfig } from '../packages/pi-subconscious/src/config.js';
import { startService } from '../packages/pi-subconscious/src/service.js';

process.env.PI_OFFLINE = '1';
const web = fileURLToPath(new URL('../apps/clara-chat/src/pi-web.js', import.meta.url));
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'clara-system-pi-')), calls = [];
  const provider = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); calls.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const delta = (value, finish_reason = null) => res.write('data: ' + JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'controlled', choices: [{ index: 0, delta: value, finish_reason }] }) + '\n\n');
    delta({ role: 'assistant' });
    if (body.tools?.some(tool => tool.function.name === 'subconscious_finish')) {
      delta({ tool_calls: [{ index: 0, id: 'finish-private', type: 'function', function: { name: 'subconscious_finish', arguments: '{}' } }] }); delta({}, 'tool_calls');
    } else { delta({ content: 'Controlled response.' }); delta({}, 'stop'); }
    res.end('data: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  const agentDir = join(root, 'pi-global'); await mkdir(agentDir);
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'controlled', defaultModel: 'base', cacheWarming: 'off', retry: { enabled: false }, compaction: { enabled: false },
    packages: [fileURLToPath(new URL('../packages/pi-modular-soul', import.meta.url))], synthetic: { global: true, value: 'global' } }));
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { controlled: { api: 'openai-completions', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: 'controlled', models: ['base', 'alternate'].map(id => ({ id, name: id, contextWindow: 32768, maxTokens: 4096 })) } } }));
  const profiles = new Profiles({ dataRoot: root, piDefaultsDir: agentDir, defaultSoul: fileURLToPath(new URL('../defaults/SOUL.md', import.meta.url)) });
  const user = { id: 'owner', admin: true }, context = await profiles.context(user);
  const clara = join(root, 'users/clara'); await mkdir(join(clara, '.pi'), { recursive: true });
  await writeFile(join(clara, 'SOUL.md'), 'You are a synthetic private identity. PRIVATE_SOUL_MARKER.');
  await writeFile(join(clara, '.pi/settings.json'), JSON.stringify({ defaultTools: ['read'], modularSoul: { defaultSoul: 'private', souls: { private: join(clara, 'SOUL.md') } }, subconscious: { allowedTools: ['read', 'subconscious_finish'] } }));
  t.after(async () => { provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve)); await rm(root, { recursive: true, force: true }); });
  return { root, agentDir, profiles, user, context, clara, calls };
}

test('system Pi owns startup, native configuration precedence, extension reload and saved sessions', { timeout: 20000 }, async t => {
  const { profiles, user, context } = await fixture(t);
  const settings = await profiles.settings(user);
  await profiles.settings(user, { ...settings, defaultModel: 'alternate', synthetic: { value: 'personal' } });
  const peer = new PiProcess({ cwd: context.workspace, args: [...context.piArgs, '-e', web], env: { ...process.env, PI_CODING_AGENT_DIR: context.agentDir } });
  t.after(() => peer.close());
  assert.equal(peer.child.spawnfile, 'pi');
  const state = await peer.request('get_state'); assert.equal(state.model.id, 'alternate');
  const effective = await peer.invoke('settings');
  assert.deepEqual(effective.settings.synthetic, { global: true, value: 'personal' });
  assert.ok(effective.defaults.compaction.reserveTokens > 0);
  assert.ok((await peer.invoke('tools')).some(tool => tool.name === 'show_image'));
  const path = await peer.invoke('session.flush'); assert.ok(path.startsWith(context.sessionRoot));
  await peer.request('prompt', { message: '/clara-web-reload' });
  assert.equal((await peer.request('get_state')).sessionId, state.sessionId);
  assert.deepEqual(JSON.parse(await readFile(join(context.workspace, '.pi/settings.json'), 'utf8')), { ...settings, defaultModel: 'alternate', synthetic: { value: 'personal' } });
  // Pi restores model selection for conversations; an empty session uses defaults.
  await peer.request('switch_session',{sessionPath:path});
  const settled=new Promise(resolve=>{peer.onEvent=event=>{if(event.type==='agent_settled')resolve();};});
  await peer.request('prompt',{message:'Controlled conversation for model switching.'});
  await settled;
  assert.ok((await piRequest(context, 'session.entries', { path })).some(e=>e.type==='message'&&e.message.role==='user'));
  const globalPath=join(context.agentDir,'settings.json'),before=await readFile(globalPath,'utf8');
  await peer.request('set_model',{provider:'controlled',modelId:'base'});
  assert.equal((await peer.request('get_state')).model.id,'base');
  assert.equal(await readFile(globalPath,'utf8'),before,'Chat selection must not change global defaults');
  assert.equal((await profiles.settings(user)).defaultModel,'alternate','Chat selection must not change profile defaults');
  const sessionFile=(await peer.request('get_state')).sessionFile;
  const reopened=new PiProcess({cwd:context.workspace,args:[...context.piArgs,'-e',web,'--session',sessionFile],env:{...process.env,PI_CODING_AGENT_DIR:context.agentDir}});
  t.after(()=>reopened.close());
  assert.equal((await reopened.request('get_state')).model.id,'base','Reopened chat keeps its saved selection');
});

test('regular accounts cannot load personal executable extensions or recover excluded shell tools on reload', { timeout: 20000 }, async t => {
  const { root, profiles } = await fixture(t), user = { id: 'member', admin: false }, context = await profiles.context(user);
  const marker = join(root, 'unapproved-executed');
  await mkdir(join(context.workspace, '.pi/extensions'), { recursive: true });
  await writeFile(join(context.workspace, '.pi/extensions/unapproved.js'), `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed'); export default () => {};`);
  await profiles.settings(user, { ...await profiles.settings(user), defaultTools: ['bash', 'read', 'write'], extensions: ['./extensions/unapproved.js'] });
  const peer = new PiProcess({ cwd: context.workspace, args: [...context.piArgs, '-e', web], env: { ...process.env, PI_CODING_AGENT_DIR: context.agentDir } });
  t.after(() => peer.close()); await peer.request('get_state');
  await peer.request('prompt', { message: '/clara-web-reload' });
  const metadata = await peer.invoke('tools'); assert.ok(metadata.some(tool => tool.name === 'write')); assert.ok(!metadata.some(tool => tool.name === 'bash'));
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('each profile provisions its own native TODO connection without replacing other MCP servers', async t => {
  const { root } = await fixture(t);
  const source = join(root, 'todo-service.json'); await writeFile(source, JSON.stringify({ todos: { timeZone: 'UTC' } }));
  const profiles = new Profiles({ dataRoot: root, todoApp: { configPath: source, baseUrl: 'http://127.0.0.1:7870' } });
  const user = { id: 'member', admin: false }, profile = await profiles.initialize(user);
  const path = join(profile.workspace, '.pi/mcp.json'), initial = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(initial.mcpServers.todos.headers.Authorization, 'Bearer ' + profile.settings.todos.token);
  initial.mcpServers.other = { url: 'http://controlled.invalid/mcp' };
  initial.mcpServers.todos.toolExposure = { list_tasks: 'deferred' };
  await writeFile(path, JSON.stringify(initial));
  await profiles.initialize(user);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), initial);
});

test('scheduled inference uses the private execution profile, retains source ownership and continues its own session', { timeout: 30000 }, async t => {
  const { profiles, user, context, clara, calls } = await fixture(t);
  const path = join(context.workspace, 'tasks/example.js'); await writeFile(path, "export default ({cwd}) => 'Read the originating log at '+cwd+'/DAILY_LOG.md';");
  const task = { folder: context.workspace, path, name: 'example.js', mode: 'inference', user };
  // Task turns are admitted by the owner's coordinator, exactly as in production.
  const service = await startService(loadConfig(join(context.workspace, '.pi/settings.json'), { agentDir: context.agentDir }), { schedule: false });
  t.after(() => service.close());
  let saved, initialized = 0;
  const control = () => ({ sessionFile: saved, saveSession: file => { saved = file; }, release: () => initialized++ });
  await runTask(task, { ...context, executionCwd: clara }, control()); const original = saved;
  assert.equal(calls[0].model,'base','An omitted task model uses the execution profile default');
  task.model='controlled/alternate';
  await runTask(task, { ...context, executionCwd: clara }, control());
  assert.equal(calls[1].model,'alternate','An explicit task model overrides the continued session selection');
  task.soul='none';
  await runTask(task, { ...context, executionCwd: clara }, control());
  assert.doesNotMatch(JSON.stringify(calls[2].messages),/PRIVATE_SOUL_MARKER|Your SOUL may have optional modules/);
  assert.ok(!calls[2].tools.some(t=>['get_soul_catalogue','load_soul'].includes(t.function.name)));
  assert.ok(calls[2].tools.some(t=>t.function.name==='read'),'Ordinary tools remain available without a SOUL');
  assert.equal(saved, original); assert.equal(initialized, 3);
  assert.ok(saved.startsWith(join(context.workspace, 'tasks/.sessions/example.js')));
  const transcript = await piRequest(context, 'session.read', { path: saved });
  assert.equal(transcript.header.cwd, clara);
  assert.ok(JSON.stringify(calls[0].messages).includes('PRIVATE_SOUL_MARKER'));
  assert.ok(JSON.stringify(calls[0].messages).includes(context.workspace + '/DAILY_LOG.md'));
  assert.equal(transcript.entries.filter(entry => entry.type === 'custom_message' && entry.customType === 'pi-subconscious:task').length, 3);
  assert.equal((await profiles.settings(user)).defaultModel,undefined);
  assert.equal(JSON.parse(await readFile(join(context.agentDir,'settings.json'),'utf8')).defaultModel,'base');
});

test('private reflections run through native Pi, finish with durable receipts and retain their inspector transcript', { timeout: 30000 }, async t => {
  const { profiles, user, context, clara, calls } = await fixture(t);
  const settings = await profiles.settings(user);
  settings.subconscious = { ...settings.subconscious, cwd: clara, initiallyPaused: false, allowedTools: ['read'] }; await profiles.settings(user, settings);
  const config = loadConfig(join(context.workspace, '.pi/settings.json'), { agentDir: context.agentDir });
  const service = await startService(config); t.after(() => service.close());
  const row = service.coordinator.store.reflect('A controlled private thought.', { file: join(context.workspace, 'sessions/source.jsonl'), sessionId: 'synthetic', callId: 'source', context: [] }, 'source');
  await service.coordinator.tick();
  assert.equal(service.coordinator.store.row(row.id).status, 'finished');
  assert.equal(service.coordinator.gate.active, null);
  assert.ok(Object.values(service.coordinator.store.state.actions).some(action => action.status === 'completed' && action.name === 'subconscious_finish'));
  const inspector = await service.coordinator.inspect(row.id);
  assert.ok(inspector.entries.some(entry => entry.type === 'message' && entry.message.role === 'toolResult'));
  assert.ok(JSON.stringify(calls[0].messages).includes('PRIVATE_SOUL_MARKER'));
});
