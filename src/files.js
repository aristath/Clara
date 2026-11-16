import { constants } from 'node:fs';
import { open, realpath, mkdir, rename, unlink, readdir, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { problem } from './accounts.js';

export function within(root, target) {
  const path = relative(root, target);
  return path === '' || (path !== '..' && !path.startsWith('../') && !isAbsolute(path));
}

export class Files {
  constructor(root) { this.root = resolve(root); }
  async path(input, writing = false) {
    if (typeof input !== 'string' || input.includes('\0')) throw problem(400, 'Choose a file in your profile.');
    const target = resolve(this.root, input), root = await realpath(this.root);
    if (!within(this.root, target) && !within(root, target)) throw problem(403, 'This file is outside your profile.');
    let existing = target, suffix = [];
    for (;;) {
      try {
        const actual = await realpath(existing);
        if (!within(root, actual)) throw problem(403, 'This file points outside your profile.');
        const path = join(actual, ...suffix.reverse());
        if (within(join(root, '.pi'), path) && path !== join(root, '.pi') && path !== join(root, '.pi/settings.json')) throw problem(403, 'This Pi runtime file is managed by Clara.');
        return path;
      } catch (error) {
        if (!writing || error.code !== 'ENOENT' || existing === this.root) throw error;
        suffix.push(relative(dirname(existing), existing)); existing = dirname(existing);
      }
    }
  }
  async read(input) {
    const path = await this.path(input), file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const info = await file.stat();
      if (!info.isFile()) throw problem(403, 'Choose an ordinary file belonging to your profile.');
      return await file.readFile();
    } finally { await file.close(); }
  }
  async write(input, content) {
    const target = await this.path(input, true);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const checked = await this.path(input, true);
    if (checked !== target) throw problem(409, 'The file location changed. Try saving again.');
    const temporary = join(dirname(target), `.${randomUUID()}.tmp`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(content); await file.sync(); await file.close();
      await this.path(input, true);
      await rename(temporary, target);
      const directory = await open(dirname(target), 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await file.close().catch(() => {}); await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  }
  async list(input = '.') {
    const path = await this.path(input);
    return readdir(path);
  }
  async info(input) { return stat(await this.path(input)); }
}
