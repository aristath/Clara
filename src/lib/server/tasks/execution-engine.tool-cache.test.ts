import { describe, it, expect, vi } from 'vitest';

// We test isToolCacheable directly. The streaming loop is covered through
// higher-level executor tests; this file pins the explicit cache policy.
import { isToolCacheable } from './tool-cache';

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

	it('does not cache spawn_agent / run_task / use_skill', () => {
		expect(isToolCacheable('spawn_agent')).toBe(false);
		expect(isToolCacheable('run_task')).toBe(false);
		expect(isToolCacheable('enqueue_task')).toBe(false);
		expect(isToolCacheable('use_skill')).toBe(false);
	});

	it('does not cache MCP tool calls (we cannot reason about them)', () => {
		expect(isToolCacheable('any_mcp_tool')).toBe(false);
		expect(isToolCacheable('searxng_web_search')).toBe(false);
	});
});

describe('streaming loop uses the cache helper', () => {
	it('imports isToolCacheable in the LLM tool loop', async () => {
		const src = await import('node:fs/promises').then((fs) =>
			fs.readFile(new URL('./llm-loop.ts', import.meta.url), 'utf-8'),
		);
		expect(src).toMatch(/isToolCacheable/);
	});
});

void vi;
