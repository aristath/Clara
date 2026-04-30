import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('$lib/server/scheduler', () => ({
	ensureWorkflowSchedulerStarted: vi.fn(async () => {}),
}));
vi.mock('$lib/server/workflows', () => ({
	listWorkflows: vi.fn(async () => []),
}));
vi.mock('$lib/server/agents', () => ({
	listAgents: vi.fn(async () => []),
}));
vi.mock('$lib/server/databases', () => ({
	listDatabases: vi.fn(async () => []),
}));

const checkLLMHealthMock = vi.hoisted(() => vi.fn());
vi.mock('$lib/server/llm', () => ({
	checkLLMHealth: checkLLMHealthMock,
}));

vi.mock('$lib/server/settings', () => ({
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
	checkLLMHealthMock.mockResolvedValue({ ok: true, models: ['qwen'] });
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
});
