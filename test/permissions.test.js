import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Files } from '../src/files.js';
import { restrictedTools, runtimeFactory } from '../src/worker.js';
import { pi } from '../src/pi.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'clara-permissions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = join(root, 'profile'), other = join(root, 'other');
  await mkdir(profile); await mkdir(other);
  await writeFile(join(other, 'private.txt'), 'another account’s private data');
  return { root, profile, other };
}

test('filesystem tools read and edit own files while rejecting traversal and symlink escapes', async t => {
  const { profile, other } = await fixture(t);
  const guide = join(other, 'task-guide.md');
  await writeFile(guide, 'Generic task-writing documentation');
  const tools = restrictedTools(profile, [guide]);
  const call = (name, args) => tools.find(tool => tool.name === name).execute('controlled-call', args, new AbortController().signal, undefined, {});
  await call('write', { path: 'notes/own.md', content: 'Original note' });
  await call('edit', { path: 'notes/own.md', edits: [{ oldText: 'Original', newText: 'Updated' }] });
  assert.equal(await readFile(join(profile, 'notes/own.md'), 'utf8'), 'Updated note');
  assert.match((await call('read', { path: 'notes/own.md' })).content[0].text, /Updated note/);
  assert.match((await call('read', { path: guide })).content[0].text, /task-writing documentation/);
  await assert.rejects(call('write', { path: guide, content: 'Unapproved source edit' }));
  await symlink(other, join(profile, 'shortcut'));
  for (const path of ['../other/private.txt', join(other, 'private.txt'), 'shortcut/private.txt']) {
    await assert.rejects(call('read', { path }));
    await assert.rejects(call('write', { path, content: 'Changed' }));
  }
  assert.equal(await readFile(join(other, 'private.txt'), 'utf8'), 'another account’s private data');
  await assert.rejects(new Files(profile).write('shortcut/new.txt', 'Outside write'));
  await call('write', { path: '.pi/settings.json', content: '{}' });
  for (const path of ['.pi/extensions/unsafe.js', '.pi/runtime/worker.json', '.pi/auth.json']) {
    await assert.rejects(call('write', { path, content: 'unapproved' }), /managed by Clara/);
  }
});

test('native Pi reload ignores personal executable configuration and preserves restricted tools', async t => {
  const { root, profile } = await fixture(t);
  const trusted = join(root, 'trusted'), agentDir = join(trusted, 'agent'), defaultsDir = join(root, 'defaults');
  await mkdir(join(profile, '.pi/extensions'), { recursive: true });
  await mkdir(join(trusted, 'resources'), { recursive: true }); await mkdir(defaultsDir);
  const marker = join(root, 'executed');
  await writeFile(join(profile, '.pi/extensions/unapproved.js'), `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed'); export default function() {}`);
  await writeFile(join(defaultsDir, 'settings.json'), JSON.stringify({ defaultProvider: 'controlled', defaultModel: 'controlled' }));
  await writeFile(join(defaultsDir, 'models.json'), JSON.stringify({ providers: { controlled: { api: 'openai-completions', baseUrl: 'https://controlled.invalid/v1', apiKey: 'controlled-fixture', models: [{ id: 'controlled', contextWindow: 32768, maxTokens: 4096 }] } } }));
  const config = { id: 'member', admin: false, workspace: profile, trusted, agentDir, defaultsDir, sessionRoot: join(profile, 'sessions'), packages: [], regularPackages: [] };
  await writeFile(join(profile, '.pi/settings.json'), JSON.stringify({ defaultTools: ['bash'], extensions: ['./extensions/unapproved.js'], packages: [join(profile, '.pi/extensions')], sessionDir: join(root, 'other'), messageTime: { timeZone: 'UTC' } }));
  const factory = await runtimeFactory(config);
  const { session } = await factory({ sessionManager: pi.SessionManager.inMemory(profile) });
  t.after(() => session.dispose());
  assert.equal(session.getActiveToolNames().includes('bash'), false);
  assert.equal(session.getActiveToolNames().includes('write'), true);
  await assert.rejects(session.executeBash('echo bypass'), /disabled/);
  await assert.rejects(access(marker), { code: 'ENOENT' });
  await session.reload();
  assert.equal(session.getActiveToolNames().includes('bash'), false);
  assert.equal(session.getActiveToolNames().includes('write'), true);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});
