import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ExecutionEvent } from '$lib/server/executor';

const emitToRunMock = vi.hoisted(() => vi.fn());
const finishRunMock = vi.hoisted(() => vi.fn());
const abortRunMock = vi.hoisted(() => vi.fn());
const executeWorkflowMock = vi.hoisted(() => vi.fn());
const getRunMock = vi.hoisted(() => vi.fn(() => undefined));

vi.mock('$lib/server/run-registry', () => ({
	startRun: vi.fn(),
	emitToRun: emitToRunMock,
	finishRun: finishRunMock,
	getRun: getRunMock,
	abortRun: abortRunMock,
}));

vi.mock('$lib/server/executor', () => ({
	executeWorkflow: executeWorkflowMock,
}));

vi.mock('$lib/server/scheduler', () => ({
	ensureWorkflowSchedulerStarted: vi.fn(async () => {}),
	wakeWorkflowScheduler: vi.fn(),
}));

vi.mock('$lib/server/workflows', () => ({
	getWorkflow: vi.fn(),
}));

vi.mock('$lib/server/settings', () => ({
	loadSettings: vi.fn(),
}));

vi.mock('$lib/server/run-log', () => ({
	startRunLog: vi.fn(),
}));

const { DELETE, GET, _pumpRun } = await import('./+server');

const settings = {
	llmBaseUrl: '',
	llmApiKey: '',
	defaultModel: 'm',
	contextSize: 0,
	mcpServers: [],
	workspace: '/tmp/ws',
};
const workflow = { id: 'w', name: 'W', schedule: null, enabled: true, steps: [] };

beforeEach(() => {
	emitToRunMock.mockReset();
	finishRunMock.mockReset();
	abortRunMock.mockReset();
	executeWorkflowMock.mockReset();
	getRunMock.mockReset();
	getRunMock.mockReturnValue(undefined);
});

async function* threeEvents(): AsyncGenerator<ExecutionEvent> {
	yield { type: 'node:start', id: 'a', label: 'A' };
	yield { type: 'node:complete', id: 'a', label: 'A', output: 'ok' };
	yield { type: 'done' };
}

describe('_pumpRun', () => {
	it('continues iterating and emits all events when write throws on first call', async () => {
		executeWorkflowMock.mockImplementation(threeEvents);
		const logger = { runId: 'r1', runDir: '/tmp/r1', log: vi.fn(), finish: vi.fn(), flush: vi.fn(async () => {}), stepLogPath: vi.fn(() => '/tmp/r1/x') };
		const entry = { abort: { signal: { aborted: false } } as unknown as AbortController };
		const write = vi.fn(() => {
			throw new Error('client disconnected');
		});
		const status = await _pumpRun(
			'w',
			workflow,
			settings,
			entry as { abort: AbortController },
			logger,
			write,
		);
		expect(status).toBe('done');
		// emitToRun received all 3 events even though write blew up
		expect(emitToRunMock).toHaveBeenCalledTimes(3);
		// finishRun marks success in the registry
		expect(finishRunMock).toHaveBeenCalledWith('w', 'done');
		// logger.finish called exactly once
		expect(logger.finish).toHaveBeenCalledTimes(1);
		expect(logger.finish).toHaveBeenCalledWith('done');
	});

	it('emits events through write when write succeeds', async () => {
		executeWorkflowMock.mockImplementation(threeEvents);
		const logger = { runId: 'r1', runDir: '/tmp/r1', log: vi.fn(), finish: vi.fn(), flush: vi.fn(async () => {}), stepLogPath: vi.fn(() => '/tmp/r1/x') };
		const entry = { abort: { signal: { aborted: false } } as unknown as AbortController };
		const lines: string[] = [];
		await _pumpRun(
			'w',
			workflow,
			settings,
			entry as { abort: AbortController },
			logger,
			(line) => lines.push(line),
		);
		expect(lines.length).toBe(3);
		expect(lines.every((l) => l.startsWith('data: '))).toBe(true);
	});

	it('marks status error when executeWorkflow throws and still finalizes', async () => {
		executeWorkflowMock.mockImplementation(async function* () {
			yield { type: 'node:start', id: 'a', label: 'A' };
			throw new Error('boom');
		});
		const logger = { runId: 'r1', runDir: '/tmp/r1', log: vi.fn(), finish: vi.fn(), flush: vi.fn(async () => {}), stepLogPath: vi.fn(() => '/tmp/r1/x') };
		const entry = { abort: { signal: { aborted: false } } as unknown as AbortController };
		const status = await _pumpRun(
			'w',
			workflow,
			settings,
			entry as { abort: AbortController },
			logger,
			() => {},
		);
		expect(status).toBe('error');
		expect(finishRunMock).toHaveBeenCalledWith('w', 'error');
		expect(logger.finish).toHaveBeenCalledWith('error');
	});

	it('marks status error when executeWorkflow emits a node:error event', async () => {
		executeWorkflowMock.mockImplementation(async function* () {
			yield { type: 'node:start', id: 'a', label: 'A' };
			yield { type: 'node:error', id: 'a', label: 'A', error: 'Step timed out after 1s' };
			yield { type: 'done' };
		});
		const logger = { runId: 'r1', runDir: '/tmp/r1', log: vi.fn(), finish: vi.fn(), flush: vi.fn(async () => {}), stepLogPath: vi.fn(() => '/tmp/r1/x') };
		const entry = { abort: { signal: { aborted: false } } as unknown as AbortController };
		const status = await _pumpRun(
			'w',
			workflow,
			settings,
			entry as { abort: AbortController },
			logger,
			() => {},
		);
		expect(status).toBe('error');
		expect(finishRunMock).toHaveBeenCalledWith('w', 'error');
		expect(logger.finish).toHaveBeenCalledWith('error');
	});
});

describe('DELETE', () => {
	it('aborts and publishes a terminal event immediately', async () => {
		getRunMock.mockReturnValue({
			status: 'running',
			events: [],
			listeners: new Set(),
			abort: new AbortController(),
			dropped: 0,
			tokenBuffers: new Map(),
		} as any);

		const res = await DELETE({
			params: { id: 'active-workflow' },
		} as any);

		expect(res.status).toBe(204);
		expect(abortRunMock).toHaveBeenCalledWith('active-workflow');
		expect(emitToRunMock).toHaveBeenCalledWith('active-workflow', { type: 'done' });
		expect(finishRunMock).toHaveBeenCalledWith('active-workflow', 'cancelled');
	});
});

describe('GET', () => {
	it('returns no content, not an error, when there is no active or recent run', async () => {
		const res = await GET({
			params: { id: 'idle-workflow' },
		} as any);

		expect(res.status).toBe(204);
		expect(res.body).toBeNull();
		expect(getRunMock).toHaveBeenCalledWith('idle-workflow');
	});
});
