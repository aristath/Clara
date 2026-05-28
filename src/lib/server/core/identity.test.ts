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

	it('writes shared SOUL.md and per-user USER.md', async () => {
		const { saveIdentity } = await freshIdentity();
		await saveIdentity({ soul: 'soul body', user: 'user body' });
		const sharedDir = join(TMP_HOME, '.clara', 'identity');
		const userDir = join(TMP_HOME, '.clara', 'users', 'user-1', 'identity');
		expect(readFileSync(join(sharedDir, 'SOUL.md'), 'utf-8')).toBe('soul body');
		expect(readFileSync(join(userDir, 'USER.md'), 'utf-8')).toBe('user body');
	});

	it('reads pre-existing files written by hand', async () => {
		const sharedDir = join(TMP_HOME, '.clara', 'identity');
		const userDir = join(TMP_HOME, '.clara', 'users', 'user-1', 'identity');
		mkdirSync(sharedDir, { recursive: true });
		mkdirSync(userDir, { recursive: true });
		writeFileSync(join(sharedDir, 'SOUL.md'), 'pre-soul', 'utf-8');
		writeFileSync(join(userDir, 'USER.md'), 'pre-user', 'utf-8');
		const { loadIdentity } = await freshIdentity();
		const id = await loadIdentity();
		expect(id).toEqual({ soul: 'pre-soul', user: 'pre-user' });
	})

	it('saveIdentity creates the directory if missing', async () => {
		const dir = join(TMP_HOME, '.clara', 'users', 'user-1', 'identity');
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

	it('explicit userId argument targets that user, not the async-context user', async () => {
		const { loadIdentity, saveIdentity } = await freshIdentity();
		await saveIdentity({ soul: 'alpha-soul', user: 'alpha-user' }, 'alpha');
		await saveIdentity({ soul: 'beta-soul', user: 'beta-user' }, 'beta');
		const alpha = await loadIdentity('alpha');
		const beta = await loadIdentity('beta');
		expect(alpha).toEqual({ soul: 'beta-soul', user: 'alpha-user' });
		expect(beta).toEqual({ soul: 'beta-soul', user: 'beta-user' });
		// SOUL is shared; USER remains per-user.
		const sharedDir = join(TMP_HOME, '.clara', 'identity');
		const alphaDir = join(TMP_HOME, '.clara', 'users', 'alpha', 'identity');
		const betaDir = join(TMP_HOME, '.clara', 'users', 'beta', 'identity');
		expect(readFileSync(join(sharedDir, 'SOUL.md'), 'utf-8')).toBe('beta-soul');
		expect(readFileSync(join(alphaDir, 'USER.md'), 'utf-8')).toBe('alpha-user');
		expect(readFileSync(join(betaDir, 'USER.md'), 'utf-8')).toBe('beta-user');
	});

	it('omitting userId falls back to currentUserId (default user)', async () => {
		const { loadIdentity, saveIdentity } = await freshIdentity();
		// No explicit userId → default user (user-1) per users.ts module.
		await saveIdentity({ soul: 'default-soul', user: 'default-user' });
		const id = await loadIdentity();
		expect(id).toEqual({ soul: 'default-soul', user: 'default-user' });
		// And the explicit fetch for the default user matches.
		const explicit = await loadIdentity('user-1');
		expect(explicit).toEqual({ soul: 'default-soul', user: 'default-user' });
	});
});
