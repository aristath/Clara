import { describe, it, expect, vi } from 'vitest';

// We test isToolCacheable directly. The streamWithTools function is internal
// and would require a heavyweight mock; the cache policy lives in a helper
// we extract for the fix.
import { isToolCacheable } from './executor-tool-cache';

describe('isToolCacheable', () => {
	it('caches fetch_url', () => {
		expect(isToolCacheable('fetch_url')).toBe(true);
	});

	it('does not cache read_file (file may change between calls)', () => {
		expect(isToolCacheable('read_file')).toBe(false);
	});

	it('does not cache write_file (mutating)', () => {
		expect(isToolCacheable('write_file')).toBe(false);
	});

	it('does not cache run_shell (side effects)', () => {
		expect(isToolCacheable('run_shell')).toBe(false);
	});

	it('does not cache list_directory (filesystem may change)', () => {
		expect(isToolCacheable('list_directory')).toBe(false);
	});

	it('does not cache spawn_agent / run_pipeline / use_skill', () => {
		expect(isToolCacheable('spawn_agent')).toBe(false);
		expect(isToolCacheable('run_pipeline')).toBe(false);
		expect(isToolCacheable('enqueue_pipeline')).toBe(false);
		expect(isToolCacheable('use_skill')).toBe(false);
	});

	it('does not cache MCP tool calls (we cannot reason about them)', () => {
		expect(isToolCacheable('any_mcp_tool')).toBe(false);
		expect(isToolCacheable('searxng_web_search')).toBe(false);
	});
});

// Bonus: assert that the executor module imports the helper, so refactors
// touching the cache surface are caught.
describe('executor uses the cache helper', () => {
	it('imports isToolCacheable from executor-tool-cache', async () => {
		const src = await import('node:fs/promises').then((fs) =>
			fs.readFile(new URL('./executor.ts', import.meta.url), 'utf-8'),
		);
		expect(src).toMatch(/isToolCacheable/);
	});
});

void vi;
