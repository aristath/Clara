import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, realpath, link, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionCatalog } from 'clara-chat/src/sessions.js';
import { Profiles } from '../src/profiles.js';
import { pi } from '../src/pi.js';
import { Files } from '../src/files.js';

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
