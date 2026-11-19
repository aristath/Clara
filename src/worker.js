import { readFile, mkdir, access } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pi, piInternal } from './pi.js';
import { Files } from './files.js';
import { personalSettings } from './profiles.js';
import { publishJSON } from './storage.js';
import { remoteTools } from './mcp.js';
import { modulePackages } from './modules.js';
import { householdSettings, toolAllowed } from './preferences.js';
import { audioExtension } from './audio.js';
import { imageExtension } from './images.js';
import { editQueue } from './queue.js';
import { allowedTool } from '../packages/pi-subconscious/src/config.js';

const { SettingsManager, DefaultResourceLoader, ModelRuntime, SessionManager, createAgentSession, initTheme,
  createAgentSessionRuntime, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createLsToolDefinition } = pi;

export function restrictedTools(root, documentation = []) {
  const files = new Files(root);
  const documents = new Map(documentation.map(path => [resolve(path), new Files(dirname(path))]));
  const reader = path => documents.get(resolve(root, path)) ?? files;
  const readOperations = { readFile: path => reader(path).read(path), access: async path => { await reader(path).path(path); } };
  return [
    createReadToolDefinition(root, { operations: readOperations }),
    createWriteToolDefinition(root, { operations: {
      writeFile: (path, content) => files.write(path, content),
      mkdir: async path => mkdir(await files.path(path, true), { recursive: true, mode: 0o700 }),
    } }),
    createEditToolDefinition(root, { operations: { ...readOperations, writeFile: (path, content) => files.write(path, content) } }),
    createLsToolDefinition(root, { operations: {
      exists: async path => { try { await files.path(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } },
      stat: path => files.info(path), readdir: path => files.list(path),
    } }),
  ];
}

export async function runtimeFactory(config, { privateExtension, privateConfig, settingsOverrides } = {}) {
  if (privateExtension) config = { ...config, private: true };
  const { FileSettingsStorage } = await piInternal('./core/settings-manager.js');
  const files = new Files(config.workspace);
  await mkdir(config.agentDir, { recursive: true, mode: 0o700 });
  // Each worker process belongs to one profile; native packages and children
  // use this directory for their private state. Preferences stay in one file.
  process.env.PI_CODING_AGENT_DIR = config.agentDir;
  const defaults = config.defaultsDir ? JSON.parse(await readFile(join(config.defaultsDir, 'settings.json'), 'utf8').catch(error=>{if(error.code==='ENOENT')return '{}';throw error;})) : {};
  if (!config.admin) delete defaults.claraAudio;
  delete defaults.modularSoul;
  const packages = config.admin ? config.packages.length ? config.packages : defaults.packages ?? [] : config.regularPackages;
  for (const name of ['models.json', 'auth.json']) {
    try { await access(join(config.agentDir, name)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const source = name === 'models.json' ? config.modelsPath ?? (config.defaultsDir && join(config.defaultsDir, name)) : config.authPath;
      if (source) await publishJSON(join(config.agentDir, name), JSON.parse(await readFile(source, 'utf8')));
    }
  }
  const web = (await import('clara-chat/src/pi-web.js')).default;
  return async ({ sessionManager, sessionStartEvent }) => {
    let session;
    const storage = new FileSettingsStorage(config.workspace, config.agentDir);
    let settingsManager = SettingsManager.fromStorage({
      withLock(scope, operation) {
        storage.withLock('project', raw => {
          const document = JSON.parse(raw ?? '{}');
          const personal = personalSettings(document, config.admin);
          const before = householdSettings(scope === 'global' ? { ...defaults, packages, ...personal } : personal, defaults);
          before.packages = modulePackages(config.admin ? before.packages ?? packages : config.regularPackages, config);
          const updated = operation(JSON.stringify(before));
          if (updated === undefined) return;
          const after = JSON.parse(updated);
          for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
            if (!config.admin && !Object.hasOwn(personalSettings({ [key]: after[key] }), key)) continue;
            if (Object.hasOwn(after, key)) document[key] = after[key]; else delete document[key];
          }
          return JSON.stringify(document, null, 2) + '\n';
        });
      },
    }, { projectTrusted: true });
    if (settingsOverrides !== undefined) {
      settingsManager.applyOverrides(settingsOverrides);
      // Extension saves and resource reloads stay local to this task session.
      settingsManager = SettingsManager.inMemory(settingsManager.getSettings(), { projectTrusted: true });
    }
    const sanitize = async () => {
      const settings = settingsManager.getSettings();
      if (!config.admin) {
        for (const path of Object.values(settings.modularSoul?.souls ?? {})) await files.path(path, true);
        const sharedMemory = join(dirname(config.workspace), 'clara', 'songya');
        for (const memory of settings.songya ?? []) {
          if (resolve(memory.store) !== sharedMemory) await files.path(memory.store, true);
          if (memory.config) await files.path(memory.config, true);
          for (const root of Object.values(memory.roots ?? {})) await files.path(root, true);
        }
        const paths = [
          settings.presence?.directory, settings.presence?.root, settings.imageWorkbench?.outputDir, settings.subconscious?.dataDir, settings.todos?.storeDirectory];
        for (const path of paths) if (path) await files.path(path, true);
      }
      settingsManager.applyOverrides({ ...householdSettings(settings, defaults), sessionDir: config.sessionRoot,
        packages: modulePackages(config.admin ? settings.packages ?? packages : config.regularPackages, config),
        ...(!config.admin && settings.imageWorkbench ? { imageWorkbench: { ...settings.imageWorkbench, allowedRoot: config.workspace } } : {}),
        subconscious: { ...settings.subconscious, configPath: join(config.workspace, '.pi/settings.json'),
          sessionFactoryModule: fileURLToPath(import.meta.url), agentDir: config.agentDir },
      });
    };
    await sanitize();
    initTheme(settingsManager.getTheme(), false);
    const nativeReload = settingsManager.reload.bind(settingsManager);
    settingsManager.reload = async () => { await nativeReload(); await sanitize(); };
    const warnings = [];
    // A fresh profile gets its first memory store once. Reads never recreate one.
    const sourcePackages = settingsManager.getSettings().packages ?? [];
    for (const source of sourcePackages) {
      if (typeof source !== 'string' || !source.startsWith('/')) continue;
      let manifest;
      try { manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')); }
      catch { continue; }
      if (manifest.name !== 'pi-songya') continue;
      try {
        const { invokeNative, loadConfig } = await import(pathToFileURL(join(source, 'src/client.ts')));
        const memories = await loadConfig(config.agentDir, config.workspace, settingsManager.getSettings());
        const receiptPath = join(config.agentDir, 'songya-store.json');
        let initialized;
        try { initialized = JSON.parse(await readFile(receiptPath, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        initialized ??= { stores: [] };
        for (const memory of memories) {
          if (initialized.stores.includes(memory.store)) continue;
          const reply = await invokeNative({ store: memory.store, user: memory.user, operation: 'initialize_store', roots: {}, args: {} });
          if (reply.error) throw new Error(reply.error);
          initialized.stores.push(memory.store);
          await publishJSON(receiptPath, initialized);
        }
      } catch { warnings.push('Your memory store is temporarily unavailable. Existing memories have been preserved.'); }
    }
    const mcpTools = new Set();
    const globalExposures = new Map();
    const permissions = defaults.clara?.toolPermissions?.[config.id]?.[config.private ? 'subconscious' : 'chat'];
    const permitted = name => config.private && ['subconscious_source','subconscious_return','subconscious_finish'].includes(name) || toolAllowed(permissions,name);
    const policy = extension => {
      extension.registerCommand('clara-queue', {description:'Edit a queued web message',handler:args=>editQueue(session,JSON.parse(args))});
      extension.registerCommand('clara-settings-tools',{description:'Refresh the settings tool catalogue',handler:async()=>{
        await publishJSON(join(config.trusted,'tools.json'),extension.getAllTools().map(({name,description,exposure,namespace})=>({name,description,exposure:defaults.clara?.toolExposure?.[name]??globalExposures.get(name)??exposure,namespace:namespace??(session.getToolDefinition(name)?.label?.startsWith('MCP:')?{name:'mcp'}:undefined)})));
      }});
      extension.on('session_start', (_event, ctx) => { for (const warning of warnings) ctx.ui.notify(warning, 'warning'); });
      extension.on('tool_call', event => {
        if(event.toolName==='subagent'&&defaults.defaultModel){
          const model=defaults.defaultProvider+'/'+defaults.defaultModel;
          const lock=request=>{request.model=model;for(const key of ['tasks','chain','parallel'])for(const child of request[key]??[])if(child&&typeof child==='object')lock(child);};
          lock(event.input);
        }
        const target = event.toolName === 'mcp' && typeof event.input?.tool==='string' ? event.input.tool : event.toolName;
        if (!permitted(event.toolName) || !permitted(target) || permissions && (event.toolName === 'mcpScript' || target!==event.toolName&&!session.getToolDefinition(target))) return {block:true,reason:'This tool is disabled for this account. Use a permitted tool directly.'};
      });
      extension.on('session_start', () => {
        const active=new Set(extension.getActiveTools());
        if(!privateConfig||privateConfig.toolPolicy)active.add('tool_search');
        for (const tool of extension.getAllTools()) {
          const definition=session.getToolDefinition(tool.name),exposure=defaults.clara?.toolExposure?.[tool.name];
          if(!globalExposures.has(tool.name))globalExposures.set(tool.name,tool.exposure);
          if(definition.label?.startsWith('MCP:'))mcpTools.add(tool.name);
          const next=!permitted(tool.name)?'hidden':exposure;
          if(next)definition.exposure=next;
          if(next==='direct')active.add(tool.name);
        }
        // Keep the original extension definitions and execution wrappers. Pi's
        // registration API gives the first owner of a tool precedence.
        session._refreshToolRegistry({activeToolNames:[...active].filter(permitted)});
      });
      if (config.admin) return;
      const allowed = new Set(config.allowedTools ?? ['read', 'write', 'edit', 'ls', 'tool_search', 'get_soul_catalogue', 'load_soul', 'presence_read', 'presence_write',
        'show_image', 'generate_image', 'edit_image', 'image_catalog', 'image_job', 'image_history', 'image_repeat', 'generate_video', 'video_job', 'video_history', 'video_repeat',
        'type_configuration', 'prepare_memory', 'search_memory', 'read_memory', 'recall_memory', 'explore_memory', 'memory_timeline', 'compose_story',
        'save_memory', 'save_entity', 'save_topic', 'save_story', 'delete_memory', 'list_files', 'read_file', 'upload_file', 'attach_file', 'replace_file', 'remove_file', 'file_status', 'organize_memory', 'import_memories', 'memory_maintenance',
        'add_scratchpad_note', 'remove_scratchpad_note', 'subconscious_reflect']);
      extension.on('tool_call', async event => {
        if (!allowed.has(event.toolName) && !mcpTools.has(event.toolName)) return { block: true, reason: 'This tool is not permitted for your account.' };
        if (event.toolName === 'upload_file') event.input.path = await files.path(event.input.path);
      });
      extension.on('user_bash', () => ({ result: { output: 'Shell access is disabled for this account.', exitCode: 1, cancelled: false, truncated: false } }));
      extension.on('session_start', () => extension.setActiveTools(extension.getActiveTools().filter(name => allowed.has(name) || mcpTools.has(name))));
    };
    const loader = new DefaultResourceLoader({
      cwd: join(config.trusted, 'resources'), agentDir: config.agentDir, settingsManager,
      noContextFiles: !config.admin,
      extensionFactories: [web, imageExtension(config), pi.createToolSearchExtension(), remoteTools(config.mcpServers ?? {}, mcpTools, defaults.clara?.toolExposure),
        ...(config.admin && config.modules?.audio?.enabled ? [audioExtension] : []), ...(privateExtension ? [privateExtension] : []), policy],
      disabledBuiltinExtensions: config.admin ? [] : ['mcp', 'codemode', 'llama.cpp'],
    });
    await loader.reload({ resolveProjectTrust: async () => true });
    const modelRuntime = await ModelRuntime.create({ authPath: join(config.agentDir, 'auth.json'), modelsPath: config.defaultsDir ? join(config.defaultsDir,'models.json') : join(config.agentDir, 'models.json') });
    const fixedModel = defaults.defaultModel && modelRuntime.getModel(defaults.defaultProvider,defaults.defaultModel);
    if (defaults.defaultModel && !fixedModel) throw new Error('The shared model is not configured. Ask the administrator to check Model settings.');
    const created = await createAgentSession({ cwd: config.workspace, agentDir: config.agentDir, settingsManager, resourceLoader: loader, modelRuntime,
      sessionManager, sessionStartEvent, ...(fixedModel ? {model:fixedModel} : {}),
      thinkingLevel:settingsManager.getDefaultThinkingLevel(),
      ...(config.admin ? {} : { customTools: restrictedTools(config.workspace,
        loader.getSkills().skills.filter(skill => skill.name === 'scheduled-tasks').map(skill => skill.filePath)),
        excludeTools: ['bash', 'powershell', 'find', 'grep', 'codemode'] }),
    });
    session = created.session;
    const prompt = session.prompt.bind(session);
    session.prompt = (text, options={}) => prompt(text,{...options,streamingBehavior: options.streamingBehavior ?? defaults.clara?.sendMode ?? 'followUp'});
    if(fixedModel){
      const select = created.session.setModel.bind(created.session);
      created.session.setModel = async model => {
        if(model.provider!==fixedModel.provider||model.id!==fixedModel.id) throw new Error('Change the shared model in Clara Settings.');
        return select(model);
      };
    }
    if (!config.admin) created.session.executeBash = async () => { throw new Error('Shell access is disabled for this account.'); };
    return { ...created, services: { cwd: config.workspace, agentDir: config.agentDir, settingsManager, resourceLoader: loader, modelRuntime, diagnostics: [] }, diagnostics: [] };
  };
}

export async function createPrivateSession(options, { privateExtension } = {}) {
  const config = JSON.parse(await readFile(join(options.agentDir, 'runtime', 'worker.json'), 'utf8'));
  config.private = true;
  const manager = options.sessionManager;
  if (!manager.getBranch().some(entry => entry.type === 'custom' && entry.customType === 'pi-modular-soul:selection')) {
    const source = options.source?.file && SessionManager.open(options.source.file);
    const selected = source && source.getBranch(options.source.entryId).findLast(entry => entry.type === 'custom' && entry.customType === 'pi-modular-soul:selection');
    const settings = JSON.parse(await readFile(join(options.agentDir, 'settings.json'), 'utf8'));
    const soul = selected?.data?.soul ?? settings.modularSoul?.defaultSoul;
    if (typeof soul === 'string') manager.appendCustomEntry('pi-modular-soul:selection', { version: 1, soul, modules: [] });
  }
  delete config.allowedTools;
  if(options.privateConfig){
    const shared=config.defaultsDir?JSON.parse(await readFile(join(config.defaultsDir,'settings.json'),'utf8')):{};
    const policy=shared.clara?.toolPermissions?.[config.id]?.subconscious;
    if(policy)options.privateConfig.toolPolicy=name=>['subconscious_source','subconscious_return','subconscious_finish'].includes(name)||toolAllowed(policy,name);
  }
  const factory = await runtimeFactory(config, { privateExtension, privateConfig:options.privateConfig });
  const result = await factory({ sessionManager: options.sessionManager });
  const tools=result.session.getAllTools();
  result.session.setActiveToolsByName(tools.filter(tool=>options.privateConfig?allowedTool(options.privateConfig,tool.name,tools):options.tools.includes(tool.name)).map(tool=>tool.name));
  return result;
}

export async function start(configPath, sessionPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const manager = sessionPath ? SessionManager.open(sessionPath, config.sessionRoot) : SessionManager.create(config.workspace, config.sessionRoot);
  const factory = await runtimeFactory(config);
  const runtime = await createAgentSessionRuntime(factory, { cwd: config.workspace, agentDir: config.agentDir, sessionManager: manager });
  const { runRpcMode } = await piInternal('./modes/rpc/rpc-mode.js');
  process.once('SIGTERM', async () => { await runtime.dispose(); process.exit(0); });
  await runRpcMode(runtime);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const position = process.argv.indexOf('--session');
  await start(process.argv[2], position >= 0 ? process.argv[position + 1] : undefined);
}
