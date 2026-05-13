import { describe, it, expect, vi, afterEach } from 'vitest';
import { callBuiltinTool, getBuiltinToolDefinitions } from './registry';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('image tools', () => {
	it('exposes generic image edit and attachment tools', () => {
		const names = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(names).toContain('edit_image');
		expect(names).toContain('attach_image');
		expect(names).toContain('read_url');
		expect(names).not.toContain('fetch_url');
		expect(names).not.toContain('list_chat_memory_review_candidates');
		expect(names).not.toContain('mark_chat_memory_reviewed');
		expect(names).toContain('scratchpad_read');
		expect(names).toContain('scratchpad_queue_claim');
		expect(names).toContain('remember_memory');
		expect(names).toContain('search_memories');
		expect(names).toContain('list_memories');
		expect(names).toContain('update_memory');
		expect(names).toContain('delete_memory');
		expect(names).not.toContain('remember_working_memory');
		expect(names).not.toContain('resolve_memory');
		expect(names).not.toContain('recolor_image');
	});

	it('exposes read_url as the only built-in URL reader', () => {
		const byName = new Map(getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => [tool.function.name, tool.function.description ?? '']));

		expect(byName.get('read_url')).toMatch(/global cached URL store/i);
	});
});

describe('task queue tool', () => {
	it('is exposed only when a task enqueuer is available', () => {
		const withoutContext = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(withoutContext).not.toContain('enqueue_task');

		const withContext = getBuiltinToolDefinitions({ taskEnqueuer: async () => '{}' })
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(withContext).not.toContain('run_task');
		expect(withContext).toContain('enqueue_task');
	});

	it('normalizes enqueue_task arguments before delegating', async () => {
		const taskEnqueuer = vi.fn(async () => '{"id":"queued"}');

		const out = await callBuiltinTool('enqueue_task', {
			task: 'worker',
			inputs: { symbol: 'EXAMPLE.US', rank: 7 },
			title: 'Generate queries for EXAMPLE.US',
			dedupe_key: 'worker:EXAMPLE.US',
			priority: 3.8,
		}, { taskEnqueuer });

		expect(out).toBe('{"id":"queued"}');
		expect(taskEnqueuer).toHaveBeenCalledWith('worker', {
			inputs: { symbol: 'EXAMPLE.US', rank: '7' },
			title: 'Generate queries for EXAMPLE.US',
			dedupeKey: 'worker:EXAMPLE.US',
			priority: 3,
		});
	});

	it('rejects malformed enqueue_task inputs before delegating', async () => {
		const taskEnqueuer = vi.fn(async () => '{"id":"queued"}');

		await expect(callBuiltinTool('enqueue_task', {
			task: 'worker',
			inputs: { payload: { nested: true } },
		}, { taskEnqueuer })).rejects.toThrow(/inputs\.payload/)

		expect(taskEnqueuer).not.toHaveBeenCalled();
	});
});
