import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { Client } from '../packages/pi-subconscious/src/client.js';
import { loadConfig } from '../packages/pi-subconscious/src/config.js';

export const subconsciousPackage = fileURLToPath(new URL('../packages/pi-subconscious', import.meta.url));
export const subconsciousEnabled = config => config.modules?.subconscious?.enabled === true;

export function modulePackages(packages = [], config = {}) {
  const result = packages.filter(item => (typeof item === 'string' ? item : item.source)?.replace(/\/+$/, '') !== subconsciousPackage);
  if (subconsciousEnabled(config)) result.push(subconsciousPackage);
  return result;
}

export function subconsciousClient(context) {
  return new Client(loadConfig(join(context.agentDir, 'settings.json'), {
    agentDir: context.agentDir, sessionFactoryModule: context.workerPath,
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
