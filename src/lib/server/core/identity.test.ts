import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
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
	return import('./identity');
}

describe('identity', () => {
	it('returns empty string for a key with no row', async () => {
		const { getIdentity } = await freshIdentity();
		expect(getIdentity('clara')).toBe('');
	});

	it('saves and reloads a keyed round-trip', async () => {
		const { getIdentity, saveIdentity } = await freshIdentity();
		saveIdentity('clara', 'I am Clara.');
		expect(getIdentity('clara')).toBe('I am Clara.');
	});

	it('keeps history: latest wins, all versions listed newest-first', async () => {
		const { getIdentity, saveIdentity, listIdentityVersions } = await freshIdentity();
		saveIdentity('clara', 'original');
		saveIdentity('clara', 'rewrite');
		expect(getIdentity('clara')).toBe('rewrite');
		expect(listIdentityVersions('clara').map((v) => [v.version, v.content])).toEqual([
			[2, 'rewrite'],
			[1, 'original'],
		]);
	});

	it('restoreIdentity re-saves an old version as the newest', async () => {
		const { getIdentity, saveIdentity, restoreIdentity, listIdentityVersions } = await freshIdentity();
		saveIdentity('clara', 'original');
		saveIdentity('clara', 'hallucinated rewrite');
		restoreIdentity('clara', 1);
		expect(getIdentity('clara')).toBe('original');
		// History is preserved, not rewritten — restore appends version 3.
		expect(listIdentityVersions('clara').map((v) => v.version)).toEqual([3, 2, 1]);
	});

	it('restoreIdentity throws on an unknown version', async () => {
		const { saveIdentity, restoreIdentity } = await freshIdentity();
		saveIdentity('clara', 'only');
		expect(() => restoreIdentity('clara', 9)).toThrow();
	});

	it('loadIdentity composes clara + active user; saveIdentityPair writes both', async () => {
		const { loadIdentity, saveIdentityPair } = await freshIdentity();
		saveIdentityPair({ soul: 'soul body', user: 'user body' });
		expect(loadIdentity()).toEqual({ soul: 'soul body', user: 'user body' });
	});

	it('explicit userId targets that user; soul stays shared', async () => {
		const { loadIdentity, saveIdentity } = await freshIdentity();
		saveIdentity('clara', 'shared-soul');
		saveIdentity('alpha', 'alpha-user');
		saveIdentity('beta', 'beta-user');
		expect(loadIdentity('alpha')).toEqual({ soul: 'shared-soul', user: 'alpha-user' });
		expect(loadIdentity('beta')).toEqual({ soul: 'shared-soul', user: 'beta-user' });
	});
});
