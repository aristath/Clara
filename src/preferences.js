import { join } from 'node:path';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

export const expand = path => resolve(path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(),path.slice(2)) : path);
export const sharedDirectory = config => expand(config.piDefaultsDir ?? join(expand(config.dataRoot ?? '~/.clara'),'shared','pi'));
export const sharedSettingsPath = config => join(sharedDirectory(config),'settings.json');
const globalKeys = ['defaultProvider','defaultModel','compaction','branchSummary','retry','images','messageTime','clara','claraAudio'];

// Pi still performs its native settings merge. These are the household's locked
// preferences, applied after the personal layer, including on resource reload.
export function householdSettings(personal, shared) {
  const settings = { ...personal };
  for (const key of globalKeys) { delete settings[key]; if (shared[key] !== undefined) settings[key]=shared[key]; }
  settings.presence = { ...settings.presence, contextMessages:shared.presence?.contextMessages ?? 5 };
  settings.songya = personal.songya?.map(store => ({ ...store, recallEnabled: store.recallEnabled !== false && shared.clara?.memoryRecallEnabled !== false }));
  settings.claraSubconscious = { ...settings.claraSubconscious, model:null };
  return settings;
}
export function toolAllowed(policy, name) {
  return policy?.tools?.[name] === 'allow' || policy?.tools?.[name] !== 'deny' && policy?.default !== 'deny';
}
