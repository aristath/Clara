import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let TMP_HOME: string;

vi.mock('node:os', async (importOriginal) => {
	const orig = await importOriginal<typeof import('node:os')>();
	return {
		...orig,
		homedir: () => TMP_HOME,
	};
});

beforeEach(() => {
	TMP_HOME = mkdtempSync(join(tmpdir(), 'identity-test-'));
});

async function freshIdentity() {
	vi.resetModules();
	const mod = await import('./identity');
	return mod;
}

describe('identity', () => {
	it('returns empty strings when files do not exist', async () => {
		const { loadIdentity } = await freshIdentity();
		const id = await loadIdentity();
		expect(id).toEqual({ soul: '', user: '' });
	});

	it('saves and reloads round-trip', async () => {
		const { loadIdentity, saveIdentity } = await freshIdentity();
		await saveIdentity({ soul: 'I am the agent.', user: 'You are the user.' });
		const id = await loadIdentity();
		expect(id).toEqual({ soul: 'I am the agent.', user: 'You are the user.' });
	});

	it('writes files at ~/.assistant/users/user-1/identity/{SOUL,USER}.md', async () => {
		const { saveIdentity } = await freshIdentity();
		await saveIdentity({ soul: 'soul body', user: 'user body' });
		const dir = join(TMP_HOME, '.assistant', 'users', 'user-1', 'identity');
		expect(readFileSync(join(dir, 'SOUL.md'), 'utf-8')).toBe('soul body');
		expect(readFileSync(join(dir, 'USER.md'), 'utf-8')).toBe('user body');
	});

	it('reads pre-existing files written by hand', async () => {
		const dir = join(TMP_HOME, '.assistant', 'users', 'user-1', 'identity');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'SOUL.md'), 'pre-soul', 'utf-8');
		writeFileSync(join(dir, 'USER.md'), 'pre-user', 'utf-8');
		const { loadIdentity } = await freshIdentity();
		const id = await loadIdentity();
		expect(id).toEqual({ soul: 'pre-soul', user: 'pre-user' });
	});

	it('saveIdentity creates the directory if missing', async () => {
		const dir = join(TMP_HOME, '.assistant', 'users', 'user-1', 'identity');
		expect(existsSync(dir)).toBe(false);
		const { saveIdentity } = await freshIdentity();
		await saveIdentity({ soul: 'a', user: 'b' });
		expect(existsSync(dir)).toBe(true);
	});

	it('partial: empty soul still persists alongside user', async () => {
		const { loadIdentity, saveIdentity } = await freshIdentity();
		await saveIdentity({ soul: '', user: 'just user' });
		const id = await loadIdentity();
		expect(id).toEqual({ soul: '', user: 'just user' });
	});
});
