import { describe, it, expect } from 'vitest';

describe('+page.server.ts load()', () => {
	it('redirects the root route to the React app', async () => {
		const { load } = await import('./+page.server');
		expect(() => load()).toThrow(expect.objectContaining({
			status: 307,
			location: '/app/overview',
		}));
	});
});
