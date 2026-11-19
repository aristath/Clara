import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Profiles } from '../src/profiles.js';
import { runtimeFactory, createPrivateSession } from '../src/worker.js';
import { pi } from '../src/pi.js';
import { editQueue } from '../src/queue.js';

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

test('private sessions inherit the source SOUL while retaining their own module selection', async t => {
  const { profiles, context, cleanup } = await fixture(t);
  const user = { id: 'member', admin: false };
  const settings = await profiles.settings(user);
  const alternate = join(context.workspace, 'alternate.md');
  await writeFile(alternate, 'Synthetic alternate identity.');
  settings.modularSoul.souls.alternate = alternate;
  await profiles.settings(user, settings);
  const source = pi.SessionManager.create(context.workspace, join(context.workspace, 'sessions'));
  source.appendCustomEntry('pi-modular-soul:selection', { version: 1, soul: 'alternate', modules: ['foreground-only'] });
  source.appendMessage({ role: 'user', content: 'Synthetic source', timestamp: 1 });
  source.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Synthetic reply' }], timestamp: 2 });
  const sessionManager = pi.SessionManager.inMemory(context.workspace);
  const options = { agentDir: context.agentDir, sessionManager, source: { file: source.getSessionFile(), entryId: source.getLeafId() }, tools: ['read'] };
  const first = await createPrivateSession(options);
  cleanup.push(() => first.session.dispose());
  const selection = () => sessionManager.getBranch().findLast(entry => entry.type === 'custom' && entry.customType === 'pi-modular-soul:selection').data;
  assert.deepEqual(selection(), { version: 1, soul: 'alternate', modules: [] });
  sessionManager.appendCustomEntry('pi-modular-soul:selection', { version: 1, soul: 'alternate', modules: ['private-notes'] });
  const resumed = await createPrivateSession(options);
  cleanup.push(() => resumed.session.dispose());
  assert.deepEqual(selection().modules, ['private-notes']);
  const defaults = pi.SessionManager.inMemory(context.workspace);
  const withoutSource = await createPrivateSession({ ...options, source: undefined, sessionManager: defaults });
  cleanup.push(() => withoutSource.session.dispose());
  assert.equal(defaults.getBranch().findLast(entry => entry.customType === 'pi-modular-soul:selection').data.soul, settings.modularSoul.defaultSoul);
});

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
  document.subconscious.allowedTools = ['read', 'write', 'edit', 'ls'];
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
  assert.ok(session.getAllTools().some(tool => tool.name === 'show_image'));
  assert.ok(write);
});

test('the shared model wins over personal preferences on a fresh worker runtime', async t => {
  const { context } = await fixture(t);
  const config = JSON.parse(await readFile(context.workerConfig, 'utf8'));
  const first = await (await runtimeFactory(config))({ sessionManager: pi.SessionManager.inMemory(config.workspace) });
  first.services.settingsManager.setDefaultModel('chosen-model');
  await first.services.settingsManager.flush();
  assert.equal(JSON.parse(await readFile(join(context.workspace, '.pi/settings.json'), 'utf8')).defaultModel, 'chosen-model');
  await first.session.dispose();
  const second = await (await runtimeFactory(config))({ sessionManager: pi.SessionManager.inMemory(config.workspace) });
  t.after(() => second.session.dispose());
  assert.equal(second.services.settingsManager.getDefaultModel(), 'controlled');
  assert.equal(second.session.model.id,'controlled');
});

test('task settings survive saves and reloads without writing the profile or shared configuration', async t => {
  const {context}=await fixture(t),config=JSON.parse(await readFile(context.workerConfig,'utf8'));
  const profilePath=join(context.workspace,'.pi/settings.json'),sharedPath=join(config.defaultsDir,'settings.json');
  const profileBefore=await readFile(profilePath,'utf8'),sharedBefore=await readFile(sharedPath,'utf8');
  const settingsOverrides={songya:[{user:'task',store:'./task-memory',recallEnabled:false}],
    modularSoul:{defaultSoul:'task',souls:{task:'./task-soul.md'}}};
  const result=await (await runtimeFactory(config,{settingsOverrides}))({sessionManager:pi.SessionManager.inMemory(config.workspace)});
  t.after(()=>result.session.dispose());
  const settings=result.services.settingsManager;
  assert.deepEqual(settings.getSettings().songya,settingsOverrides.songya);
  assert.equal(settings.getSettings().modularSoul.defaultSoul,'task');
  assert.ok(settings.getSettings().modularSoul.souls.default);
  settings.setTheme('light');await settings.flush();await settings.reload();
  assert.deepEqual(settings.getSettings().songya,settingsOverrides.songya);
  assert.equal(settings.getSettings().modularSoul.defaultSoul,'task');
  assert.equal(settings.getSettings().theme,'light');
  assert.equal(await readFile(profilePath,'utf8'),profileBefore);
  assert.equal(await readFile(sharedPath,'utf8'),sharedBefore);
});


test('editing and steering native queued messages preserves images and rejects stale edits',async t=>{
  const {context}=await fixture(t),config=JSON.parse(await readFile(context.workerConfig,'utf8'));
  const {session}=await (await runtimeFactory(config))({sessionManager:pi.SessionManager.inMemory(config.workspace)});
  t.after(()=>session.dispose());
  const image={type:'image',mimeType:'image/png',data:'synthetic-image-data'};
  await session._queueFollowUp('first',[image]);await session._queueFollowUp('second');
  session.agent.followUpQueue.messages[0].timestamp=123456;
  editQueue(session,{queue:'followUp',index:0,text:'first',action:'edit',replacement:'edited'});
  assert.deepEqual(session.getFollowUpMessages(),['edited','second']);
  assert.deepEqual(session.agent.followUpQueue.messages[0].content[1],image);
  editQueue(session,{queue:'followUp',index:0,text:'edited',action:'send'});
  assert.deepEqual(session.getSteeringMessages(),['edited']);assert.deepEqual(session.getFollowUpMessages(),['second']);
  assert.deepEqual(session.agent.steeringQueue.messages[0].content[1],image);
  assert.equal(session.agent.steeringQueue.messages[0].timestamp,123456);
  assert.throws(()=>editQueue(session,{queue:'followUp',index:0,text:'edited',action:'edit',replacement:'stale'}),/already moved/);
  assert.deepEqual(session.getFollowUpMessages(),['second']);
});

test('native tool execution honours permissions, MCP exposure and the household model for delegation',async t=>{
  const {root,context}=await fixture(t),config=JSON.parse(await readFile(context.workerConfig,'utf8'));
  const extension=join(root,'tools.js');
  await writeFile(extension,`export default pi=>{for(const name of ['mcp_demo_read','mcp_demo_delete','mcp_demo_extra','subagent','mcp'])pi.registerTool({name,label:'MCP: '+name,description:name,exposure:'deferred',parameters:{type:'object',properties:{}},execute:async()=>({content:[]})});};`);
  config.admin=true;config.packages=[extension];
  const path=join(config.defaultsDir,'settings.json'),shared=JSON.parse(await readFile(path,'utf8'));
  shared.clara={toolExposure:{mcp_demo_read:'direct',mcp_demo_delete:'direct'},toolPermissions:{member:{chat:{default:'allow',tools:{mcp_demo_delete:'deny'}}}}};
  await writeFile(path,JSON.stringify(shared));
  const {session,extensionsResult}=await (await runtimeFactory(config))({sessionManager:pi.SessionManager.inMemory(config.workspace)});
  t.after(()=>session.dispose());const errors=[];
  assert.deepEqual(extensionsResult.errors,[]);
  await session.bindExtensions({mode:'rpc',onError:error=>errors.push(error)});
  assert.deepEqual(errors,[]);
  assert(session.getActiveToolNames().includes('mcp_demo_read'));
  assert(!session.getCallableToolNames().includes('mcp_demo_delete'));
  await session.prompt('/clara-settings-tools');
  const catalog=JSON.parse(await readFile(join(config.trusted,'tools.json'),'utf8'));
  assert.equal(catalog.find(tool=>tool.name==='mcp_demo_delete').exposure,'direct','Permission denial must not change the global exposure switch');
  assert(session.getActiveToolNames().includes('tool_search'));
  const found=await session.getToolDefinition('tool_search').execute('search',{query:'mcp_demo_extra',limit:1});
  assert.deepEqual(found.details.loaded,['mcp_demo_extra']);
  assert(session.getActiveToolNames().includes('mcp_demo_extra'));
  const denied=await session.extensionRunner.emitToolCall({type:'tool_call',toolCallId:'denied',toolName:'mcp_demo_delete',input:{}});
  assert.equal(denied.block,true);
  const alias=await session.extensionRunner.emitToolCall({type:'tool_call',toolCallId:'proxy',toolName:'mcp',input:{tool:'unregistered_alias'}});
  assert.equal(alias.block,true);
  const input={model:'different/model',tasks:[{model:'different/model',task:'Synthetic task'}]};
  await session.extensionRunner.emitToolCall({type:'tool_call',toolCallId:'delegate',toolName:'subagent',input});
  assert.equal(input.model,'controlled/controlled');assert.equal(input.tasks[0].model,'controlled/controlled');
});
