import { describe, it, expect, vi, afterEach } from 'vitest';
import { callBuiltinTool } from './tools';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(body: string) {
	const mock = vi.fn(async () => new Response(body, { status: 200 }));
	vi.stubGlobal('fetch', mock);
	return mock;
}

describe('fetch_url tool', () => {
	it('returns clean text when content fits within the cap', async () => {
		stubFetch('<html><body><p>hello world</p></body></html>');
		const out = await callBuiltinTool('fetch_url', { url: 'http://x' });
		expect(out).toBe('hello world');
	});

	it('appends a truncation marker when content exceeds 50_000 chars', async () => {
		const big = 'x'.repeat(60_000);
		stubFetch(big);
		const out = await callBuiltinTool('fetch_url', { url: 'http://x' });
		expect(out).toBeTruthy();
		expect(out!.length).toBeGreaterThan(50_000);
		expect(out!).toContain('[truncated: 10000 additional chars not shown');
		expect(out!).toContain('total 60000');
	});
});
