import { describe, it, expect, vi, afterEach } from 'vitest';
import { callBuiltinTool, getBuiltinToolDefinitions } from './registry';

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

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

	it('decodes common HTML entities', async () => {
		stubFetch('<p>Tom &amp; Jerry&nbsp;&#x27;test&#x27; &lt;ok&gt;</p>');
		const out = await callBuiltinTool('fetch_url', { url: 'http://x' });
		expect(out).toBe("Tom & Jerry 'test' <ok>");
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

	it('times out slow requests', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('fetch', vi.fn((_url, init?: RequestInit) => new Promise((_resolve, reject) => {
			init?.signal?.addEventListener('abort', () => {
				const err = new Error('aborted');
				err.name = 'AbortError';
				reject(err);
			});
		})));

		const promise = callBuiltinTool('fetch_url', { url: 'http://x' });
		const assertion = expect(promise).rejects.toThrow(/Request timed out after 15s/);
		await vi.advanceTimersByTimeAsync(15_000);
		await assertion;
	});
});

describe('image tools', () => {
	it('exposes generic image edit and attachment tools', () => {
		const names = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => tool.function.name);
		expect(names).toContain('edit_image');
		expect(names).toContain('attach_image');
		expect(names).toContain('save_research_note');
		expect(names).toContain('read_url');
		expect(names).toContain('scratchpad_read');
		expect(names).toContain('scratchpad_queue_claim');
		expect(names).not.toContain('recolor_image');
	});

	it('marks fetch_url as the uncached fallback and read_url as the preferred cached tool', () => {
		const byName = new Map(getBuiltinToolDefinitions()
			.filter((tool) => tool.type === 'function')
			.map((tool) => [tool.function.name, tool.function.description ?? '']));

		expect(byName.get('fetch_url')).toMatch(/uncached/i);
		expect(byName.get('fetch_url')).toMatch(/Prefer read_url/i);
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
});
