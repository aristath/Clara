import { mkdir, readFile, realpath, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { problem, userID } from './accounts.js';
import { publishJSON, serial } from './storage.js';
import { Files, within } from './files.js';
import { sharedDirectory, sharedSettingsPath } from './preferences.js';
import { subconsciousPackage, modulePaths, modulePackages } from './modules.js';

export const expand = path => {
  if (path === '~') return resolve(homedir());
  if (path.startsWith('~/')) return resolve(join(homedir(), path.slice(2)));
  return resolve(path);
};
export class Profiles {
  prepare = serial();
  constructor(config) { this.config = config; this.root = expand(config.dataRoot ?? '~/.clara'); }
  folder(id) { return join(this.root, 'users', userID(id)); }
  trusted(id) { return join(this.folder(id), '.pi', 'runtime'); }
  async json(path, absent) {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return absent; throw problem(503, `Configuration needs repair: ${path}`); }
  }
  async initialize(user) {
    return this.prepare(async () => {
      const workspace = this.folder(user.id), trusted = this.trusted(user.id);
      const previous = await this.json(join(trusted, 'profile.json'));
      if (previous) {
        try { await access(join(workspace, '.pi/settings.json')); }
        catch { throw problem(503, 'Your profile configuration is temporarily unavailable. Restore it to continue; existing data has been preserved.'); }
      }
      await mkdir(workspace, { recursive: true, mode: 0o700 });
      const guard = new Files(workspace);
      for (const directory of ['.pi', 'sessions', 'media', 'uploads', 'tasks']) {
        await mkdir(await guard.path(directory, true), { recursive: true, mode: 0o700 });
      }
      await mkdir(trusted, { recursive: true, mode: 0o700 });
      const settingsPath = join(workspace, '.pi/settings.json');
      let settings = await this.json(await guard.path(settingsPath, true));
      if (!settings) {
        // Isolation keys only. Administrator-controlled values (presence context count,
        // automatic recall, private tool set) live once in the shared Pi settings and reach this
        // profile through Pi's normal merge — pinning them here would shadow the global value.
        settings = {
          sessionDir: join(workspace, 'sessions'), modularSoul: { defaultSoul: 'default', souls: { default: join(workspace, 'SOUL.md') } },
          presence: { directory: join(workspace, 'presence'), root: workspace, user: user.id, defaultUser: user.id, agentUser: 'clara' },
          songya: [{ store: join(workspace, 'songya'), user: user.id, roots: {} },
            { store: join(this.root, 'users', 'clara', 'songya'), user: 'clara', roots: {} }],
          subconscious: { dataDir: join(workspace, 'subconscious'), initiallyPaused: true },
        };
        if (this.config.todoApp) {
          const source = await this.json(expand(this.config.todoApp.configPath));
          const base = source.todos ?? source;
          const { revision, listen, timeZone, maxRequestBytes, maxResponseBytes, pageSize } = base;
          settings.todos = { revision, listen, timeZone, maxRequestBytes, maxResponseBytes, pageSize,
            token: randomBytes(32).toString('hex'), storeDirectory: join(workspace, 'todos') };
        }
        await publishJSON(settingsPath, settings);
      } else if (this.stripAdminTuning(settings)) {
        // Existing profile carried administrator-controlled values; drop them so the shared global applies.
        await publishJSON(settingsPath, settings);
      }
      if (this.config.todoApp && settings.todos?.token) {
        const path = join(workspace, '.pi/mcp.json');
        const document = await this.json(path, { mcpServers: {} });
        const existing = document.mcpServers?.todos;
        const todos = { exposure: 'direct', ...existing, url: `${this.config.todoApp.baseUrl.replace(/\/+$/, '')}/mcp`,
          headers: { ...existing?.headers, Authorization: `Bearer ${settings.todos.token}` } };
        if (JSON.stringify(document.mcpServers?.todos) !== JSON.stringify(todos)) await publishJSON(path, { ...document, mcpServers: { ...document.mcpServers, todos } });
      }
      const soulPath = await this.soulLocation(user, settings, guard);
      try { await readFile(soulPath); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (previous) throw problem(503, 'Your SOUL document is temporarily unavailable. Restore it to continue; existing data has been preserved.');
        if (this.config.defaultSoul) {
          await guard.write('SOUL.md', (await readFile(expand(this.config.defaultSoul), 'utf8')).replaceAll('{{SOUL_PATH}}', join(workspace, 'SOUL.md')));
        }
      }
      return { workspace, trusted, guard, settings };
    });
  }
  // Remove administrator-controlled values that were once pinned per profile. They now live once in
  // the shared Pi settings and reach the profile through Pi's merge, so a per-profile copy would only
  // shadow the global decision. Returns true when the document changed.
  stripAdminTuning(settings) {
    let changed = false;
    if (settings.presence && 'contextMessages' in settings.presence) { delete settings.presence.contextMessages; changed = true; }
    if (Array.isArray(settings.songya)) for (const entry of settings.songya) if (entry && 'recallEnabled' in entry) { delete entry.recallEnabled; changed = true; }
    if (settings.subconscious && 'allowedTools' in settings.subconscious) { delete settings.subconscious.allowedTools; changed = true; }
    return changed;
  }
  async soulLocation(user, _settings, files = new Files(this.folder(user.id))) {
    return files.path('SOUL.md', true);
  }
  async context(user) {
    const { workspace, trusted, guard } = await this.initialize(user);
    // This is administrator-owned configuration, never read from user files.
    const overrides = this.config.users?.[user.id] ?? {};
    const sessionRoot = join(workspace, 'sessions');
    const stateFile = join(workspace, 'chat-state.json');
    const mediaDir = join(workspace, 'media');
    const agentDir = sharedDirectory(this.config);
    const profile = { id: user.id, admin: user.admin, workspace, documentation: this.config.modules?.subconscious?.enabled ? [join(subconsciousPackage, 'skills/tasks/SKILL.md')] : [], audio: this.config.modules?.audio?.enabled === true,
      ...(overrides.allowedTools ? { allowedTools: overrides.allowedTools } : {}) };
    const modules = Object.fromEntries(Object.keys(modulePaths).map(key => [key, { enabled: this.config.modules?.[key]?.enabled === true }]));
    modules.audio = { enabled: user.admin && profile.audio };
    await publishJSON(join(trusted, 'profile.json'), profile);
    const piArgs = ['--approve', '--session-dir', sessionRoot, '-e', fileURLToPath(new URL('./extension.js', import.meta.url)), '--clara-profile', join(trusted, 'profile.json')];
    if (!user.admin) {
      // CLI flags (not settings) enforce the sandbox: no user-authored extensions or context
      // files, and no command or code-execution tools. These exclusions sit above a profile's own
      // settings, so editing defaultTools cannot re-enable them: bash/powershell run commands,
      // find/grep run external search binaries, and codemode executes scripts.
      piArgs.push('--no-extensions', '--no-context-files', '--exclude-tools', 'bash,powershell,find,grep,codemode');
      for (const source of modulePackages(this.config.regularPackages ?? [], { ...this.config, admin: false })) {
        const path = typeof source === 'string' ? source : source.source;
        if (!path || /:(\/|$)/.test(path) || path.startsWith('npm:') || path.startsWith('git:') || /^https?:/.test(path))
          throw problem(503, 'Regular-account packages must reference administrator-managed package checkouts.');
        // Whole-package discovery: Pi loads this checkout's extensions, skills, prompts and themes.
        piArgs.push('-e', path);
      }
      piArgs.push('-e', 'builtin:mcp');
    }
    const subconsciousConfig = join(workspace, '.pi/settings.json');
    let integrationWarning;
    if (this.config.imageWorkbench) {
      const service = this.config.imageWorkbench;
      const credentials = await this.prepare(async () => {
        const path = join(workspace, '.pi', 'settings.json');
        const value = await this.json(path);
        if (!value.imageWorkbench?.token) {
          value.imageWorkbench = { ...value.imageWorkbench, token: randomBytes(32).toString('base64url') };
          await publishJSON(path, value);
        }
        return { id: `clara_${user.id}`, secret: value.imageWorkbench.token };
      });
      let configuredOutput = mediaDir;
      try {
        const response = await fetch(`${service.baseUrl.replace(/\/+$/, '')}/api/tokens`, {
          method: 'POST', headers: { Authorization: `Bearer ${service.adminToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...credentials, name: `Clara ${user.id}`, role: 'operator', owner: user.id, outputDir: mediaDir }),
          signal: AbortSignal.timeout(2000), redirect: 'error',
        });
        if (!response.ok) throw problem(503, 'Image Workbench could not configure this account. Its existing files and credentials are preserved.');
        const result = await response.json();
        if (result.token?.owner !== user.id || result.secret !== credentials.secret) throw problem(503, 'Image Workbench returned another account’s credentials.');
        configuredOutput = result.token.outputDir;
      } catch {
        integrationWarning = 'Image Workbench is temporarily unavailable. Its existing requests and files are preserved.';
      }
      const path = join(workspace, '.pi', 'settings.json');
      const value = await this.json(path);
      const imageWorkbench = {
        ...value.imageWorkbench, baseUrl: service.baseUrl, token: credentials.secret, outputDir: configuredOutput,
        ...(user.admin ? {} : { allowedRoot: workspace }),
        // Origin-relative so generated media loads same-origin from whichever host the
        // UI is on (public or LAN); an absolute publicUrl pinned here 403s cross-site.
        publicBaseUrl: '/services/images',
      };
      if (JSON.stringify(value.imageWorkbench) !== JSON.stringify(imageWorkbench)) await publishJSON(path, { ...value, imageWorkbench });
    }
    const sessionRoots = [sessionRoot];
    const validateSessionPath = async path => {
      const actual = await realpath(path);
      for (const root of sessionRoots) {
        try { if (within(await realpath(root), actual)) return; } catch { /* An unavailable store grants no access. */ }
      }
      throw problem(403, 'This chat belongs to another profile.');
    };
    const mediaRoots = [workspace];
    const validateFile = async (path, { displayed = false } = {}) => {
      const actual = await realpath(path);
      if (user.admin && displayed) return;
      for (const root of mediaRoots) {
        try { if (within(await realpath(root), actual)) return; } catch { /* Continue checking the healthy owned roots. */ }
      }
      throw problem(403, 'This file belongs to another profile.');
    };
    return {
      ...this.config, modules, contextKey: `${user.id}:${user.admin ? 'admin' : 'user'}`, workspace,
      sendMode: (await this.json(sharedSettingsPath(this.config), {})).clara?.sendMode ?? 'followUp',
      agentDir, piArgs, sessionRoot, sessionRoots, stateFile, uploadDir: join(workspace, 'uploads'), subconsciousConfig,
      lockWorkspace: true, validateSessionPath, validateFile,
      innerLife: { ...this.config.innerLife, ...overrides.innerLife, presencePackage: modulePaths.presence, subconsciousPackage, subconsciousConfig },
      user, files: guard, integrationWarning,
    };
  }
  async settings(user, input) {
    const { guard } = await this.initialize(user);
    if (input !== undefined) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem(400, 'Pi settings must be a JSON object.');
      await guard.write('.pi/settings.json', `${JSON.stringify({ ...input, sessionDir: join(this.folder(user.id), 'sessions') }, null, 2)}\n`);
    }
    return JSON.parse((await guard.read('.pi/settings.json')).toString());
  }
  async soul(user, text) {
    const { guard, settings } = await this.initialize(user);
    const path = await this.soulLocation(user, settings, guard);
    if (text !== undefined) {
      if (typeof text !== 'string') throw problem(400, 'SOUL content must be text.');
      await guard.write(path, text);
    }
    try { return (await readFile(path)).toString(); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
}
