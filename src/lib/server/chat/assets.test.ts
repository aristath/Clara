import { describe, expect, it, vi } from 'vitest';

vi.mock('../core/user-db', () => ({ stmts: {} }));

import { sniffMime } from './assets';

describe('sniffMime', () => {
	it('detects AVIF even when the filename or declared type says jpeg', () => {
		const buffer = Buffer.alloc(32);
		buffer.writeUInt32BE(24, 0);
		buffer.write('ftyp', 4);
		buffer.write('avif', 8);

		expect(sniffMime(buffer)).toBe('image/avif');
	});

	it('detects HEIC containers that local browser uploads may declare loosely', () => {
		const buffer = Buffer.alloc(32);
		buffer.writeUInt32BE(24, 0);
		buffer.write('ftyp', 4);
		buffer.write('heic', 8);

		expect(sniffMime(buffer)).toBe('image/heic');
	});
});
