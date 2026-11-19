import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { piRequest } from './pi.js';
import { taskHeader } from '../packages/pi-subconscious/src/tasks.js';
import { problem } from './accounts.js';

const taskName = /^[\w-][\w.-]*\.(js|ts)$/;
const sessionName = /^[\w.:-]+\.jsonl$/;
async function list(guard, path) {
  try { return await guard.list(path); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export async function inspectTasks(profiles, user, scheduler, id, offset) {
  const { workspace, guard } = await profiles.initialize(user);
  if (id !== null) {
    const [name, file, extra] = id.split('/');
    if (!taskName.test(name) || !sessionName.test(file) || extra !== undefined) throw problem(400, 'Choose a task session from the list.');
    const path = await guard.path(`tasks/.sessions/${name}/${file}`);
    const entries = await (profiles.config.requestPi ?? piRequest)({ ...profiles.config, workspace, agentDir: profiles.config.piDefaultsDir }, 'session.entries', { path });
    const start = Math.max(0, Number(offset) || 0), end = start + 50;
    return { conversation: { id: 'task/' + id, title: name, kind: 'task', status: 'Saved session', sessionFile: path },
      entries: entries.slice(start, end), total: entries.length, next: end < entries.length ? end : null };
  }
  let progress = { tasks: {} };
  try { progress = JSON.parse(await readFile(join(workspace, '.pi/runtime/tasks.json'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const names = new Set([...(await list(guard, 'tasks')), ...(await list(guard, 'tasks/.sessions'))].filter(name => taskName.test(name)));
  const items = await Promise.all([...names].sort().map(async name => {
    const row = { name, ...progress.tasks[name], sessions: [] };
    try { Object.assign(row, taskHeader((await guard.read('tasks/' + name)).toString())); }
    catch (error) { if (error.code === 'ENOENT') row.removed = true; else row.error = error.message; }
    row.error = scheduler?.errors.get(user.id + '/' + name) ?? row.error;
    row.sessions = (await list(guard, 'tasks/.sessions/' + name)).filter(file => sessionName.test(file)).sort().reverse()
      .map(file => ({ id: 'task/' + name + '/' + file, timestamp: file.slice(0, 24).replace(/T(\d+)-(\d+)-(\d+)-/, 'T$1:$2:$3.') }));
    return row;
  }));
  const active = scheduler?.gate.active;
  return { enabled: !!scheduler, active: active?.id.startsWith(user.id + '/') ? { ...active, name: active.id.slice(user.id.length + 1) } : null,
    waitingForChat: scheduler?.gate.busy() ?? false, items };
}
