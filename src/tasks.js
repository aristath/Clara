import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { subconsciousPackage, subconsciousEnabled } from './modules.js';

export async function createTasks(config, accounts, profiles) {
  if (!subconsciousEnabled(config) || config.tasks?.enabled === false) return;
  const { TaskScheduler } = await import(pathToFileURL(join(subconsciousPackage, 'src/tasks.js')));
  const { runTask } = await import(pathToFileURL(join(subconsciousPackage, 'src/task-runner.js')));
  const scheduler = new TaskScheduler({
    tickMs: config.tasks?.tickMs ?? 30000,
    users: async () => Object.values((await accounts.read()).users).filter(user => !user.disabled)
      .map(user => ({ id: user.id, admin: user.admin, folder: profiles.folder(user.id) })),
    prepare: async user => ({ ...await profiles.context(user), taskLockDir: join(config.dataRoot, 'shared/task-scheduler') }),
    execute: runTask,
  });
  return scheduler;
}
