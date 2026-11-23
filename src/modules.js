import { readFile, mkdir } from 'node:fs/promises';
import { sharedDirectory } from './preferences.js';
import { publishJSON } from './storage.js';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { Client } from '../packages/pi-subconscious/src/client.js';
import { loadConfig } from '../packages/pi-subconscious/src/config.js';

export const moduleDefinitions = {
  modularSoul: 'packages/pi-modular-soul',
  songya: 'packages/pi-songya',
  presence: 'packages/pi-presence',
  claraUi: 'apps/clara-chat/packages/pi-clara-ui',
  imageWorkbench: 'packages/pi-image-workbench',
  sessionArchive: 'packages/pi-session-archive',
  messageTime: 'packages/pi-message-time',
  scratchpad: 'packages/pi-scratchpad',
  notebooks: 'packages/pi-notebooks',
  subconscious: 'packages/pi-subconscious',
};
export const modulePaths = Object.fromEntries(Object.entries(moduleDefinitions).map(([key, path]) =>
  [key, fileURLToPath(new URL('../' + path, import.meta.url))]));
export const subconsciousPackage = modulePaths.subconscious;
export const subconsciousEnabled = config => config.modules?.subconscious?.enabled === true;
// Administrator-controlled policy: the tools a private inference session may use. One global
// value, applied to every profile through Pi's settings merge (private-runtime reads the merged
// subconscious.allowedTools). Presence count and auto-recall intentionally have no Clara seed:
// pi-presence and pi-songya supply their own defaults, and the administrator overrides globally.
export const SUBCONSCIOUS_DEFAULT_TOOLS = ['read', 'ls', 'find', 'grep', 'type_configuration', 'prepare_memory',
  'search_memory', 'read_memory', 'memory_timeline', 'compose_story',
  'save_memory', 'save_entity', 'save_topic', 'save_story', 'presence_read', 'presence_write'];
const source = item => (typeof item === 'string' ? item : item?.source)?.replace(/\/+$/, '');
const names = new Map(Object.entries(modulePaths).map(([key, path]) => [path.split('/').at(-1), key]));
const bundledSource = item => modulePaths[names.get(source(item))] ?? source(item);

export function modulePackages(packages = [], config = {}) {
  const paths = new Set(Object.values(modulePaths));
  const allowed = new Set((config.regularPackages ?? []).map(bundledSource));
  const result = packages.filter(item => !paths.has(bundledSource(item)));
  for (const [key, path] of Object.entries(modulePaths)) {
    if (config.modules?.[key]?.enabled === true && (config.admin !== false || allowed.has(path))) result.push(path);
  }
  return result;
}

export function subconsciousClient(context) {
  return new Client(loadConfig(join(context.workspace, '.pi/settings.json'), {
    agentDir: context.agentDir,
  }));
}

export async function stopSubconscious(client) {
  try {
    await client.call('stop', {}, { timeout: 0 });
    for (;;) {
      await delay(50);
      await client.call('ping');
    }
  } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
  }
}

export async function configureModules(config) {
  const directory = sharedDirectory(config);
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'settings.json');
  const settings = JSON.parse(await readFile(path, 'utf8').catch(error => { if (error.code === 'ENOENT') return '{}'; throw error; }));
  const packages = modulePackages(settings.packages ?? [], config);
  const subconscious = { ...settings.subconscious, allowedTools: settings.subconscious?.allowedTools ?? SUBCONSCIOUS_DEFAULT_TOOLS, autoStart: false };
  const next = { ...settings, packages, subconscious };
  if (JSON.stringify(next) !== JSON.stringify(settings)) await publishJSON(path, next);
}
