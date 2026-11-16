import { mkdir, readFile, realpath, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { problem, userID } from './accounts.js';
import { publishJSON, serial } from './storage.js';
import { Files, within } from './files.js';

export const expand = path => resolve(path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
// Pi owns settings merging. Only its executable/resource configuration is kept
// out of the personal layer; capabilities come from the trusted runtime record.
export const PERSONAL_FIELDS = new Set([
  'defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'modelThinkingLevels', 'thinkingBudgets',
  'hideThinkingBlock', 'showCacheMissNotices', 'steeringMode', 'followUpMode', 'transport', 'httpIdleTimeoutMs',
  'compaction', 'branchSummary', 'retry', 'images', 'enabledModels', 'cacheWarming', 'markdown',
  'theme', 'tuiMode', 'doubleEscapeAction', 'quietStartup', 'terminal', 'modularSoul', 'messageTime',
]);
export function personalSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem(400, 'Pi settings must be a JSON object.');
  return Object.fromEntries(Object.entries(value).filter(([key]) => PERSONAL_FIELDS.has(key)));
}

export class Profiles {
  prepare = serial();
  constructor(config) { this.config = config; this.root = expand(config.dataRoot ?? '~/.clara'); }
  folder(id) { return join(this.root, 'users', userID(id)); }
  trusted(id) { return join(this.root, 'shared', 'pi-runtime', userID(id)); }
  async json(path, absent) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return absent; throw problem(503, `Configuration needs repair: ${path}`); }
  }
  async initialize(user) {
    return this.prepare(async () => {
      const workspace = this.folder(user.id), trusted = this.trusted(user.id);
      const previous = await this.json(join(trusted, 'worker.json'));
      if (previous) {
        try { await access(join(workspace, '.pi/settings.json')); }
        catch { throw problem(503, 'Your profile configuration is temporarily unavailable. Restore it to continue; existing data has been preserved.'); }
      }
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      const guard = new Files(workspace);
      for (const directory of ['.pi', 'sessions', 'media', 'uploads']) {
        await mkdir(await guard.path(directory, true), { recursive: true, mode: 0o700 });
      }
      await mkdir(trusted, { recursive: true, mode: 0o700 });
      const settingsPath = join(workspace, '.pi/settings.json');
      let settings = await this.json(await guard.path(settingsPath, true));
      if (!settings) {
        settings = { sessionDir: './sessions', modularSoul: { defaultSoul: 'default', souls: { default: './SOUL.md' } } };
        await publishJSON(settingsPath, settings);
      }
      const soulPath = await this.soulLocation(user, settings, guard);
      try { await readFile(soulPath); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (soulPath === await guard.path('SOUL.md', true) && this.config.defaultSoul) {
          await guard.write('SOUL.md', (await readFile(expand(this.config.defaultSoul), 'utf8')).replaceAll('{{SOUL_PATH}}', join(workspace, 'SOUL.md')));
        }
      }
      return { workspace, trusted, guard, settings };
    });
  }
  async soulLocation(user, settings, files = new Files(this.folder(user.id))) {
    const soul = settings.modularSoul, selected = soul?.souls?.[soul.defaultSoul] ?? './SOUL.md';
    const target = resolve(this.folder(user.id), selected);
    const approved = this.config.users?.[user.id]?.soulPath;
    if (approved && target === expand(approved)) return target;
    return files.path(target, true);
  }
  async context(user) {
    const { workspace, trusted, guard } = await this.initialize(user);
    // This is administrator-owned configuration, never read from user files.
    const overrides = this.config.users?.[user.id] ?? {};
    const sessionRoot = expand(overrides.sessionRoot ?? join(workspace, 'sessions'));
    const stateFile = expand(overrides.stateFile ?? join(trusted, 'chat-state.json'));
    const mediaDir = expand(overrides.mediaDir ?? join(workspace, 'media'));
    const worker = {
      id: user.id, admin: user.admin, workspace, agentDir: join(trusted, 'agent'),
      defaultsDir: this.config.piDefaultsDir && expand(this.config.piDefaultsDir),
      sessionRoot, trusted, mediaDir,
      mcpServers: { ...(this.config.mcpServers ?? {}), ...(overrides.mcpServers ?? {}) },
      packages: this.config.packages ?? [], regularPackages: this.config.regularPackages ?? [],
      integrations: structuredClone({
        presence: { root: this.root, user: user.id, defaultUser: user.id, agentUser: 'clara', directory: join(workspace, 'presence') },
        songya: { store: join(workspace, 'memories'), user: user.id, agentUser: 'clara', recallEnabled: true, roots: {} },
        ...(this.config.integrations ?? {}), ...(overrides.integrations ?? {}),
      }),
      ...(overrides.worker?.authPath ? { authPath: expand(overrides.worker.authPath) } : {}),
      ...(overrides.worker?.modelsPath ? { modelsPath: expand(overrides.worker.modelsPath) } : {}),
      ...(overrides.worker?.allowedTools ? { allowedTools: overrides.worker.allowedTools } : {}),
    };
    await mkdir(worker.agentDir, { recursive: true, mode: 0o700 });
    await mkdir(join(trusted, 'resources'), { recursive: true, mode: 0o700 });
    await mkdir(sessionRoot, { recursive: true, mode: 0o700 });
    await mkdir(mediaDir, { recursive: true, mode: 0o700 });
    const subconsciousConfig = expand(overrides.subconsciousConfig ?? join(trusted, 'subconscious.json'));
    if (!overrides.subconsciousConfig && !await this.json(subconsciousConfig)) {
      await publishJSON(subconsciousConfig, {
        dataDir: join(workspace, 'subconscious'), workspace, agentDir: worker.agentDir,
        profileRoot: workspace, initiallyPaused: true,
        sessionFactoryModule: fileURLToPath(new URL('./worker.js', import.meta.url)),
        allowedTools: ['read', 'write', 'edit', 'ls', 'type_configuration', 'prepare_memory', 'search_memory', 'read_memory', 'memory_timeline',
          'compose_story', 'save_memory', 'save_entity', 'save_topic', 'save_story', 'presence_read', 'presence_write',
          'add_scratchpad_note', 'remove_scratchpad_note'],
      });
    }
    worker.subconsciousConfig = subconsciousConfig;
    if (this.config.todoApp && !worker.integrations.mcp?.mcpServers?.todos) {
      const service = this.config.todoApp;
      const path = join(expand(service.profilesDirectory), user.id + '.json');
      const taskConfig = await this.prepare(async () => {
        let value = await this.json(path);
        if (!value) {
          const base = await this.json(expand(service.configPath));
          if (!base) throw problem(503, 'Task service configuration is unavailable.');
          value = { ...base, profilesDirectory: '', token: randomBytes(32).toString('hex'),
            storeDirectory: expand(overrides.todoStoreDirectory ?? join(workspace, 'tasks')), webhookUrl: '' };
          await publishJSON(path, value);
        }
        return value;
      });
      worker.mcpServers.todos = { url: service.baseUrl.replace(/\/+$/, '') + '/mcp', headers: { Authorization: 'Bearer ' + taskConfig.token } };
    }
    if (user.admin && worker.integrations.mcp?.mcpServers) {
      Object.assign(worker.integrations.mcp.mcpServers, worker.mcpServers);
      worker.mcpServers = {};
    }
    let integrationWarning;
    if (this.config.imageWorkbench) {
      const service = this.config.imageWorkbench;
      const credentials = await this.prepare(async () => {
        const path = join(trusted, 'image-credential.json');
        let value = await this.json(path);
        if (!value) {
          value = { id: 'clara_' + user.id, secret: randomBytes(32).toString('base64url') };
          await publishJSON(path, value);
        }
        return value;
      });
      let configuredOutput = mediaDir;
      try {
        const response = await fetch(service.baseUrl.replace(/\/+$/, '') + '/api/tokens', {
          method: 'POST', headers: { Authorization: 'Bearer ' + service.adminToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...credentials, name: 'Clara ' + user.id, role: 'operator', owner: user.id, outputDir: mediaDir }),
          signal: AbortSignal.timeout(2000), redirect: 'error',
        });
        if (!response.ok) throw problem(503, 'Image Workbench could not configure this account. Its existing files and credentials are preserved.');
        const result = await response.json();
        if (result.token?.owner !== user.id || result.secret !== credentials.secret) throw problem(503, 'Image Workbench returned another account’s credentials.');
        configuredOutput = result.token.outputDir;
      } catch {
        integrationWarning = 'Image Workbench is temporarily unavailable. Its existing requests and files are preserved.';
      }
      worker.integrations['image-workbench'] = {
        baseUrl: service.baseUrl, token: credentials.secret, outputDir: configuredOutput, ...(!user.admin ? { allowedRoot: workspace } : {}),
        publicBaseUrl: (this.config.publicUrl ?? '') + '/services/images',
        ...(overrides.imageDefaults ?? {}),
      };
    }
    // All package-specific files are private to this user's agent directory.
    for (const [name, value] of Object.entries(worker.integrations)) {
      if (!/^[a-z][a-z0-9-]*$/.test(name)) throw problem(503, 'Invalid trusted integration name.');
      await publishJSON(join(worker.agentDir, name + '.json'), value);
    }
    const runtimePath = join(trusted, 'worker.json');
    await publishJSON(runtimePath, worker);
    const sessionRoots = [sessionRoot, ...(overrides.sessionRoots ?? []).map(expand)];
    const validateSessionPath = async path => {
      const actual = await realpath(path);
      for (const root of sessionRoots) {
        try { if (within(await realpath(root), actual)) return; } catch { /* An unavailable store grants no access. */ }
      }
      throw problem(403, 'This chat belongs to another profile.');
    };
    const mediaRoots = [workspace, ...(overrides.mediaRoots ?? []).map(expand)];
    const validateFile = async path => {
      const actual = await realpath(path);
      for (const root of mediaRoots) {
        try { if (within(await realpath(root), actual)) return; } catch { /* Continue checking the healthy owned roots. */ }
      }
      throw problem(403, 'This file belongs to another profile.');
    };
    return {
      ...this.config, contextKey: `${user.id}:${user.admin ? 'admin' : 'user'}`, workspace,
      agentDir: worker.agentDir, sessionRoot, sessionRoots, stateFile, uploadDir: join(workspace, 'uploads'),
      lockWorkspace: true, validateSessionPath, validateFile,
      workerPath: fileURLToPath(new URL('./worker.js', import.meta.url)), workerConfig: runtimePath,
      innerLife: { ...this.config.innerLife, ...overrides.innerLife, subconsciousConfig },
      user, files: guard, integrationWarning,
    };
  }
  async settings(user, input) {
    const { guard } = await this.initialize(user);
    if (input !== undefined) {
      const personal = personalSettings(input);
      const rejected = Object.keys(input).filter(key => !PERSONAL_FIELDS.has(key) && key !== 'sessionDir');
      if (rejected.length) throw problem(403, `These settings are administrator-controlled: ${rejected.join(', ')}`);
      if (personal.modularSoul?.souls) for (const path of Object.values(personal.modularSoul.souls)) {
        const approved = this.config.users?.[user.id]?.soulPath;
        if (!approved || resolve(this.folder(user.id), path) !== expand(approved)) await guard.path(path, true);
      }
      await guard.write('.pi/settings.json', JSON.stringify({ ...personal, sessionDir: './sessions' }, null, 2) + '\n');
    }
    return JSON.parse((await guard.read('.pi/settings.json')).toString());
  }
  async soul(user, text) {
    const { guard, settings } = await this.initialize(user);
    const path = await this.soulLocation(user, settings, guard);
    if (text !== undefined) {
      if (typeof text !== 'string') throw problem(400, 'SOUL content must be text.');
      if (within(this.folder(user.id), path)) await guard.write(path, text);
      else {
        // Only an explicitly administrator-bound existing SOUL can live outside
        // the profile. Its owning directory supplies the same guarded writes.
        await new Files(resolve(path, '..')).write(path, text);
      }
    }
    try { return (await readFile(path)).toString(); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
}
