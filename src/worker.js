import './warnings.js';
import { readFile, mkdir, access, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pi, piInternal } from './pi.js';
import { Files } from './files.js';
import { personalSettings } from './profiles.js';
import { expand } from './profiles.js';
import { publishJSON } from './storage.js';
import { remoteTools } from './mcp.js';

const { SettingsManager, DefaultResourceLoader, ModelRuntime, SessionManager, createAgentSession, initTheme,
  createAgentSessionRuntime, createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition,
  createLsToolDefinition } = pi;

export function restrictedTools(root) {
  const files = new Files(root);
  const readOperations = { readFile: path => files.read(path), access: async path => { await files.path(path); } };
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

// Only these local packages require explicit agentDir injection. Other packages
// continue to load through Pi's native administrator-controlled package loader.
const scopedPackages = new Set(['pi-presence', 'pi-songya', 'pi-image-workbench']);
export async function runtimeFactory(config, { privateExtension } = {}) {
  const { FileSettingsStorage } = await piInternal('./core/settings-manager.js');
  const files = new Files(config.workspace);
  await mkdir(config.agentDir, { recursive: true, mode: 0o700 });
  let defaults = {};
  if (config.defaultsDir) defaults = JSON.parse(await readFile(join(config.defaultsDir, 'settings.json'), 'utf8'));
  const sources = config.admin ? (config.packages.length ? config.packages : defaults.packages ?? []) : config.regularPackages;
  const packageSources = [];
  for (const source of sources) {
    if (typeof source === 'string' && source.startsWith('npm:') && config.defaultsDir) {
      const spec = source.slice(4), name = spec.match(/^(@[^/]+\/[^@]+|[^@]+)/)?.[0];
      if (name) {
        const installed = join(config.defaultsDir, 'npm/node_modules', name);
        try {
          const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'));
          const version = spec.slice(name.length).replace(/^@/, '');
          if (!version || manifest.version === version) { packageSources.push(installed); continue; }
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    }
    packageSources.push(typeof source === 'string' && !source.startsWith('npm:') && !source.startsWith('git:') && !source.startsWith('https:') ?
      source.startsWith('~/') ? expand(source) : resolve(config.defaultsDir ?? config.trusted, source) : source);
  }
  const factories = [], packages = [];
  const warnings = [];
  for (const source of packageSources) {
    let name, manifest;
    if (typeof source === 'string' && source.startsWith('/')) {
      try { manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8')); name = manifest.name; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (scopedPackages.has(name)) {
      const extension = await import(pathToFileURL(join(source, manifest.pi.extensions[0])));
      if (name === 'pi-songya') {
        try {
          const { invokeNative, loadConfig } = await import(pathToFileURL(join(source, 'src/client.ts')));
          const configuration = await loadConfig(config.agentDir);
          const receiptPath = join(config.agentDir, 'songya-store.json');
          let receipt;
          try { receipt = JSON.parse(await readFile(receiptPath, 'utf8')); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
          if (receipt?.store !== configuration.store) {
            const reply = await invokeNative({ store: configuration.store, user: configuration.user, operation: 'initialize_store', roots: {}, args: {} });
            if (reply.error) throw new Error(reply.error);
            await publishJSON(receiptPath, { store: configuration.store });
          }
        } catch { warnings.push('Your memory store is temporarily unavailable. Existing memories have been preserved.'); }
      }
      factories.push(extension.createExtension({ agentDir: config.agentDir }));
    } else packages.push(source);
  }
  let savedSettings = {};
  try { savedSettings = JSON.parse(await readFile(join(config.agentDir, 'settings.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const selectedPackages = config.admin ? [...new Map([...packages, ...(savedSettings.packages ?? [])].map(source => [JSON.stringify(source), source])).values()] : packages;
  const trustedSettings = { ...defaults, ...savedSettings, packages: selectedPackages, defaultProjectTrust: 'always',
    ...(config.subconsciousConfig ? { claraSubconscious: { configPath: config.subconsciousConfig } } : {}) };
  // Personal identity and data locations never inherit from another profile.
  delete trustedSettings.modularSoul;
  delete trustedSettings.sessionDir;
  await publishJSON(join(config.agentDir, 'settings.json'), trustedSettings);
  for (const name of ['models.json', 'auth.json']) {
    try { await access(join(config.agentDir, name)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Models may be a shared administrator-managed definition. Credentials
      // are copied only when explicitly configured for this profile.
      const source = name === 'models.json' ? config.modelsPath ?? (config.defaultsDir && join(config.defaultsDir, name)) : config.authPath;
      if (source) await publishJSON(join(config.agentDir, name), JSON.parse(await readFile(source, 'utf8')));
    }
  }
  const web = (await import('clara-chat/src/pi-web.js')).default;
  return async ({ sessionManager, sessionStartEvent }) => {
    const storage = new FileSettingsStorage(config.workspace, config.agentDir);
    const settingsManager = SettingsManager.fromStorage({
      withLock(scope, operation) {
        storage.withLock(scope, raw => {
          const safe = scope === 'project' && raw !== undefined ? JSON.stringify(personalSettings(JSON.parse(raw))) : raw;
          return operation(safe);
        });
      },
    }, { projectTrusted: true });
    const sanitize = async () => {
      const soul = settingsManager.getSettings().modularSoul;
      if (!config.admin && soul?.souls) for (const path of Object.values(soul.souls)) await files.path(path, true);
      settingsManager.applyOverrides({ sessionDir: config.sessionRoot });
    };
    await sanitize();
    // Pi's CLI initializes this in RPC mode too: extension UI uses the theme.
    initTheme(settingsManager.getTheme(), false);
    const nativeReload = settingsManager.reload.bind(settingsManager);
    settingsManager.reload = async () => { await nativeReload(); await sanitize(); };
    const mcpTools = new Set();
    const policy = extension => {
      extension.on('session_start', (_event, ctx) => { for (const warning of warnings) ctx.ui.notify(warning, 'warning'); });
      if (config.admin) return;
      const allowed = new Set(config.allowedTools ?? ['read', 'write', 'edit', 'ls', 'get_soul_catalogue', 'load_soul', 'presence_read', 'presence_write',
        'generate_image', 'edit_image', 'image_catalog', 'image_job', 'image_history', 'image_repeat', 'generate_video', 'video_job', 'video_history', 'video_repeat',
        'type_configuration', 'prepare_memory', 'search_memory', 'read_memory', 'recall_memory', 'explore_memory', 'memory_timeline', 'compose_story',
        'save_memory', 'save_entity', 'save_topic', 'save_story', 'list_files', 'read_file', 'upload_file', 'attach_file', 'replace_file', 'remove_file', 'file_status', 'organize_memory', 'import_memories', 'memory_maintenance',
        'add_scratchpad_note', 'remove_scratchpad_note', 'subconscious_reflect']);
      extension.on('tool_call', async event => {
        if (!allowed.has(event.toolName) && !mcpTools.has(event.toolName)) return { block: true, reason: 'This tool is not permitted for your account.' };
        if (event.toolName === 'upload_file') event.input.path = await files.path(event.input.path);
      });
      extension.on('user_bash', () => ({ result: { output: 'Shell access is disabled for this account.', exitCode: 1, cancelled: false, truncated: false } }));
      extension.on('session_start', () => extension.setActiveTools(extension.getActiveTools().filter(name => allowed.has(name) || mcpTools.has(name))));
    };
    const loader = new DefaultResourceLoader({
      // Discovery occurs in an administrator-owned directory. The native
      // SettingsManager still reads the actual profile's .pi/settings.json.
      cwd: join(config.trusted, 'resources'), agentDir: config.agentDir, settingsManager,
      noContextFiles: !config.admin,
      extensionFactories: [...factories, web, remoteTools(config.mcpServers ?? {}, mcpTools), ...(privateExtension ? [privateExtension] : []), policy],
      disabledBuiltinExtensions: config.admin ? [] : ['mcp', 'codemode', 'tool-search', 'llama.cpp'],
    });
    await loader.reload({ resolveProjectTrust: async () => true });
    const modelRuntime = await ModelRuntime.create({ authPath: join(config.agentDir, 'auth.json'), modelsPath: join(config.agentDir, 'models.json') });
    const customTools = config.admin ? undefined : restrictedTools(config.workspace);
    const created = await createAgentSession({ cwd: config.workspace, agentDir: config.agentDir, settingsManager, resourceLoader: loader, modelRuntime,
      sessionManager, sessionStartEvent, customTools,
      ...(config.admin ? {} : { excludeTools: ['bash', 'powershell', 'find', 'grep', 'codemode', 'tool_search'] }),
    });
    if (!config.admin) created.session.executeBash = async () => { throw new Error('Shell access is disabled for this account.'); };
    return { ...created, services: { cwd: config.workspace, agentDir: config.agentDir, settingsManager, resourceLoader: loader, modelRuntime, diagnostics: [] }, diagnostics: [] };
  };
}

export async function createPrivateSession(options, { privateExtension } = {}) {
  const config = JSON.parse(await readFile(join(dirname(options.agentDir), 'worker.json'), 'utf8'));
  const denied = new Set(['bash', 'powershell', 'find', 'grep', 'codemode', 'tool_search']);
  config.allowedTools = options.tools.filter(name => !denied.has(name));
  const factory = await runtimeFactory(config, { privateExtension });
  const result = await factory({ sessionManager: options.sessionManager });
  result.session.setActiveToolsByName(config.allowedTools);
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
