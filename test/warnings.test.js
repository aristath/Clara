import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

test('only the SQLite experimental notice is suppressed in processes and threads', () => {
  const preload = new URL('../src/warnings.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--import', preload, '--input-type=module', '--eval', `
    import { Worker } from 'node:worker_threads';
    import { spawnSync } from 'node:child_process';
    const notice = 'SQLite is an experimental feature and might change at any time';
    await import('node:sqlite');
    process.emitWarning(notice, 'ExperimentalWarning');
    process.emitWarning(notice, { type: 'ExperimentalWarning' });
    process.emitWarning(Object.assign(new Error(notice), { name: 'ExperimentalWarning' }));
    process.emitWarning('Other experimental feature', 'ExperimentalWarning');
    process.emitWarning('An ordinary warning', { type: 'Warning', code: 'KEEP_ME' });
    process.emitWarning(notice, 'Warning');
    await new Promise((resolve, reject) => {
      const worker = new Worker(\`
        import('node:sqlite').then(() => {
          process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
          process.emitWarning('Thread warning stays visible', 'ExperimentalWarning');
        });
      \`, { eval: true });
      worker.once('error', reject); worker.once('exit', resolve);
    });
    const child = spawnSync(process.execPath, ['--eval', \`
      require('node:sqlite');
      process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
      process.emitWarning('Child warning stays visible', 'ExperimentalWarning');
    \`], { encoding: 'utf8' });
    process.stderr.write(child.stderr);
    if (child.status !== 0) process.exitCode = 1;
  `], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /ExperimentalWarning: SQLite is an experimental feature/);
  assert.match(result.stderr, /ExperimentalWarning: Other experimental feature/);
  assert.match(result.stderr, /\[KEEP_ME\] Warning: An ordinary warning/);
  assert.match(result.stderr, /Warning: SQLite is an experimental feature/);
  assert.match(result.stderr, /ExperimentalWarning: Thread warning stays visible/);
  assert.match(result.stderr, /ExperimentalWarning: Child warning stays visible/);
});
