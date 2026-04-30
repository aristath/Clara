import { describe, it, expect } from 'vitest';
import { runShell } from './shell';

describe('runShell', () => {
	it('captures stdout', async () => {
		const { stdout } = await runShell('echo hello');
		expect(stdout.trim()).toBe('hello');
	});

	it('captures stderr separately', async () => {
		const { stderr } = await runShell('echo oops 1>&2');
		expect(stderr.trim()).toBe('oops');
	});

	it('rejects on non-zero exit', async () => {
		await expect(runShell('exit 7')).rejects.toThrow();
	});

	it('respects cwd', async () => {
		const { stdout } = await runShell('pwd', '/tmp');
		expect(stdout.trim()).toBe('/tmp');
	});

	it('honours timeout (rejects after the specified seconds)', async () => {
		await expect(runShell('sleep 5', undefined, 1)).rejects.toThrow();
	}, 8000);
});
