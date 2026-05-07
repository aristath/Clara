import { describe, it, expect } from 'vitest';
import { runShell } from './shell';

describe('runShell', () => {
	it('captures stdout', async () => {
		const { stdout, exitCode } = await runShell('echo hello');
		expect(stdout.trim()).toBe('hello');
		expect(exitCode).toBe(0);
	});

	it('captures stderr separately', async () => {
		const { stderr } = await runShell('echo oops 1>&2');
		expect(stderr.trim()).toBe('oops');
	});

	it('captures non-zero exit without rejecting', async () => {
		const { exitCode } = await runShell('exit 7');
		expect(exitCode).toBe(7);
	});

	it('respects cwd', async () => {
		const { stdout } = await runShell('pwd', '/tmp');
		expect(stdout.trim()).toBe('/tmp');
	});

	it('does not apply a hidden timeout when timeout is omitted', async () => {
		const { stdout } = await runShell(`${process.execPath} -e "setTimeout(() => console.log('done'), 50)"`);
		expect(stdout.trim()).toBe('done');
	});

	it('treats timeout 0 as no limit', async () => {
		const { stdout } = await runShell(`${process.execPath} -e "setTimeout(() => console.log('done'), 50)"`, undefined, 0);
		expect(stdout.trim()).toBe('done');
	});

	it('passes explicit environment variables to the child process', async () => {
		const { stdout } = await runShell(
			`${process.execPath} -e "console.log(process.env.ASSISTANT_USER_ID)"`,
			undefined,
			0,
			{ ASSISTANT_USER_ID: 'user-2' },
		);
		expect(stdout.trim()).toBe('user-2');
	});

	it('honours timeout (rejects after the specified seconds)', async () => {
		await expect(runShell('sleep 5', undefined, 1)).rejects.toThrow(/timed out after 1s/);
	}, 8000);
});
