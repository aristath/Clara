import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, symlink, rm, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Files } from '../src/files.js';
import { restrictedTools } from '../src/extension.js';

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
  for (const path of ['.pi/extensions/unsafe.js', '.pi/runtime/profile.json', '.pi/auth.json']) {
    await assert.rejects(call('write', { path, content: 'unapproved' }), /managed by Clara/);
  }
});
