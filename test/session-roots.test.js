import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rename, rm, symlink, realpath, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionCatalog } from 'clara-chat/src/sessions.js';
import { Profiles } from '../src/profiles.js';
import { pi } from '../src/pi.js';
import { Files } from '../src/files.js';

test('owned existing sessions stay in place and an unavailable store does not hide healthy chats', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-session-roots-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const existing = join(root, 'existing-sessions'); await mkdir(existing);
  const original = pi.SessionManager.create(root, existing);
  original.appendMessage({ role: 'user', content: 'An existing owned conversation', timestamp: 1 });
  const profiles = new Profiles({ dataRoot: root, users: { owner: { sessionRoots: [existing] } } });
  const owner = await profiles.context({ id: 'owner', admin: true });
  const member = await profiles.context({ id: 'member', admin: false });
  const current = pi.SessionManager.create(owner.workspace, owner.sessionRoot);
  current.appendMessage({ role: 'user', content: 'A current owned conversation', timestamp: 2 });
  const catalog = new SessionCatalog(owner);
  let listing = await catalog.list();
  assert.equal(listing.sessions.length, 2);
  assert.ok(listing.sessions.some(row => row.path === original.getSessionFile()));
  await assert.rejects(member.validateSessionPath(original.getSessionFile()), { status: 403 });
  await rename(existing, existing + '-unavailable');
  listing = await catalog.list();
  assert.equal(listing.sessions.length, 2);
  assert.equal(listing.sessions.find(row => row.path === original.getSessionFile()).unavailable, true);
  assert.ok(listing.warnings.length);
  assert.equal(listing.sessions.find(row => row.path === current.getSessionFile()).unavailable, undefined);
});

test('profile aliases and published files with retained hard links remain readable inside their owner folder', async t => {
  const root = await mkdtemp(join(tmpdir(), 'clara-file-alias-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'profile'); await mkdir(folder);
  const alias = join(root, 'alias'); await symlink(folder, alias);
  const files = new Files(alias);
  await files.write('own.txt', 'Owned bytes');
  await link(join(folder, 'own.txt'), join(root, 'backend-workspace-link'));
  assert.equal((await files.read(await realpath(join(folder, 'own.txt')))).toString(), 'Owned bytes');
});
