import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition, createLsToolDefinition } from '@earendil-works/pi-coding-agent';
import { Files } from './files.js';
import { imageExtension } from './images.js';
import { audioExtension } from './audio.js';
import { toolAllowed } from './preferences.js';

export function restrictedTools(workspace, documentation = []) {
  const files = new Files(workspace), documents = new Map(documentation.map(path => [resolve(path), new Files(dirname(path))]));
  const reader = path => documents.get(resolve(workspace, path)) ?? files;
  const read = { readFile: path => reader(path).read(path), access: async path => { await reader(path).path(path); } };
  return [
    createReadToolDefinition(workspace, { operations: read }),
    createWriteToolDefinition(workspace, { operations: { writeFile: (path, text) => files.write(path, text), mkdir: async path => { await files.path(path, true); } } }),
    createEditToolDefinition(workspace, { operations: { ...read, writeFile: (path, text) => files.write(path, text) } }),
    createLsToolDefinition(workspace, { operations: {
      exists: async path => { try { await files.path(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } },
      stat: path => files.info(path), readdir: path => files.list(path),
    } }),
  ];
}
// Account capabilities only. Pi loads and merges its own configuration.
export default function claraTools(pi) {
  pi.registerFlag('clara-profile', { description: 'Administrator-managed Clara account capabilities', type: 'string' });
  let config, files, permissions, allowed;
  pi.on('session_start', async () => {
    const path = pi.getFlag('clara-profile');
    if (!path) return;
    config = JSON.parse(await readFile(path, 'utf8')); files = new Files(config.workspace);
    imageExtension(config)(pi);
    if (config.admin && config.audio) audioExtension(pi);
    const settings = pi.getSettings();
    permissions = settings.clara?.toolPermissions?.[config.id]?.chat;
    pi.setActiveTools(pi.getActiveTools().filter(name => toolAllowed(permissions, name)));
    if (config.admin) return;
    for (const tool of restrictedTools(config.workspace, config.documentation)) pi.registerTool(tool);
    for (const path of [settings.presence?.directory, settings.presence?.root, settings.imageWorkbench?.outputDir, settings.subconscious?.dataDir, settings.todos?.storeDirectory, settings.scratchpad?.directory]) if (path) await files.path(path, true);
    for (const path of Object.values(settings.modularSoul?.souls ?? {})) await files.path(path, true);
    const sharedMemory = resolve(config.workspace, '../clara/songya');
    for (const memory of settings.songya ?? []) {
      if (resolve(memory.store) !== sharedMemory) await files.path(memory.store, true);
      for (const path of Object.values(memory.roots ?? {})) await files.path(path, true);
    }
    allowed = new Set(config.allowedTools ?? ['read', 'write', 'edit', 'ls', 'tool_search', 'get_soul_catalogue', 'load_soul', 'presence_read', 'presence_write',
      'show_image', 'generate_image', 'edit_image', 'image_catalog', 'image_job', 'image_history', 'image_repeat', 'generate_video', 'video_job', 'video_history', 'video_repeat',
      'type_configuration', 'prepare_memory', 'search_memory', 'read_memory', 'recall_memory', 'explore_memory', 'memory_timeline', 'compose_story',
      'save_memory', 'save_entity', 'save_topic', 'save_story', 'delete_memory', 'list_files', 'read_file', 'upload_file', 'attach_file', 'replace_file', 'remove_file', 'file_status', 'organize_memory', 'import_memories', 'memory_maintenance',
      'add_scratchpad_note', 'remove_scratchpad_note', 'subconscious_reflect']);
    pi.setActiveTools(pi.getActiveTools().filter(name => toolAllowed(permissions, name) && (allowed.has(name) || name.startsWith('mcp__'))));
  });
  pi.on('before_agent_start', () => { if (config) pi.setActiveTools(pi.getActiveTools().filter(name => toolAllowed(permissions, name) && (config.admin || allowed?.has(name) || name.startsWith('mcp__')))); });
  pi.on('tool_call', async event => {
    if (!config) return;
    if (!toolAllowed(permissions, event.toolName)) return { block: true, reason: 'This tool is disabled for this account.' };
    if (config.admin) return;
    if (!allowed?.has(event.toolName) && !event.toolName.startsWith('mcp__')) return { block: true, reason: 'This tool is not permitted for your account.' };
    if (event.toolName === 'upload_file') event.input.path = await files.path(event.input.path);
  });
  pi.on('user_bash', () => config && !config.admin ? { result: { output: 'Shell access is disabled for this account.', exitCode: 1, cancelled: false, truncated: false } } : undefined);
}
