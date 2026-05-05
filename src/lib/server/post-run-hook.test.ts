import { describe, it, expect, vi, beforeEach } from 'vitest';

const getPipelineMock = vi.hoisted(() => vi.fn());
const startRunLogMock = vi.hoisted(() => vi.fn());
const executePipelineMock = vi.hoisted(() => vi.fn());

vi.mock('./task-pipelines', () => ({ getPipeline: getPipelineMock, listTasks: vi.fn(() => []) }));
vi.mock('./run-log', () => ({ startRunLog: startRunLogMock }));
vi.mock('./pipeline-executor', () => ({ executePipeline: executePipelineMock }));

import { fireHook } from './post-run-hook';

const settings = {
	llmBaseUrl: '',
	llmApiKey: '',
	defaultModel: 'm',
	contextSize: 0,
	mcpServers: [],
	workspace: '/tmp/ws',
};

beforeEach(() => {
	getPipelineMock.mockReset();
	startRunLogMock.mockReset();
	executePipelineMock.mockReset();
});

describe('fireHook', () => {
	it('runs the hook pipeline with run_id injected and finishes the logger as done', async () => {
		getPipelineMock.mockReturnValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] });
		const finish = vi.fn();
		startRunLogMock.mockReturnValue({ runId: 'hook-run', log: vi.fn(), finish });
		executePipelineMock.mockImplementation(async function* () {});

		await fireHook('h', 'parent-run-id', settings);

		expect(getPipelineMock).toHaveBeenCalledWith('h');
		expect(executePipelineMock).toHaveBeenCalled();
		const callArgs = executePipelineMock.mock.calls[0];
		expect(callArgs[5]).toEqual({ run_id: 'parent-run-id' });
		expect(finish).toHaveBeenCalledWith('done');
	});

	it('finishes as error when the hook throws', async () => {
		getPipelineMock.mockReturnValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] });
		const finish = vi.fn();
		startRunLogMock.mockReturnValue({ runId: 'hook-run', log: vi.fn(), finish });
		executePipelineMock.mockImplementation(async function* () {
			throw new Error('boom');
		});
		await fireHook('h', 'p', settings);
		expect(finish).toHaveBeenCalledWith('error');
	});

	it('returns silently when the hook pipeline is missing', async () => {
		getPipelineMock.mockReturnValue(null);
		await fireHook('missing', 'p', settings);
		expect(executePipelineMock).not.toHaveBeenCalled();
		expect(startRunLogMock).not.toHaveBeenCalled();
	});
});
