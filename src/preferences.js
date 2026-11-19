import { join } from 'node:path';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
export const expand = path => resolve(path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
export const sharedDirectory = config => expand(config.piDefaultsDir ?? join(homedir(), '.pi/agent'));
export const sharedSettingsPath = config => join(sharedDirectory(config), 'settings.json');
export function toolAllowed(policy, name) { return policy?.tools?.[name] === 'allow' || policy?.tools?.[name] !== 'deny' && policy?.default !== 'deny'; }
