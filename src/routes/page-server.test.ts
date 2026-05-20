import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$lib/server/scheduling/scheduler', () => ({
	ensureSchedulerStarted: vi.fn(async () => {}),
}));
vi.mock('$lib/server/instructions/agents', () => ({
	listAgents: vi.fn(async () => []),
}));

const checkLLMHealthMock = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/integrations/llm', () => ({
	checkLLMHealth: checkLLMHealthMock,
}));

vi.mock('$lib/server/core/settings', () => ({
	loadSettings: vi.fn(async () => ({
		llmBaseUrl: 'http://192.168.1.11:8080/v1',
		llmApiKey: 'topsecret',
		defaultModel: 'qwen',
		contextSize: 0,
		mcpServers: [],
	})),
}));

beforeEach(() => {
	checkLLMHealthMock.mockReset();
	checkLLMHealthMock.mockResolvedValue({ ok: true, models: ['qwen'], modelContexts: { qwen: 262144 } });
});

describe('+page.server.ts load()', () => {
	it('passes the configured llmBaseUrl and llmApiKey to checkLLMHealth', async () => {
		const { load } = await import('./+page.server');
		await load();
		expect(checkLLMHealthMock).toHaveBeenCalledWith(
			'http://192.168.1.11:8080/v1',
			'topsecret',
		);
	});

	it('returns model context windows from the configured endpoint', async () => {
		const { load } = await import('./+page.server');
		await expect(load()).resolves.toMatchObject({
			modelContexts: { qwen: 262144 },
		});
	});
});
