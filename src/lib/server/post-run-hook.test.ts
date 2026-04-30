import { describe, it, expect, vi, beforeEach } from 'vitest';

const getWorkflowMock = vi.hoisted(() => vi.fn());
const startRunLogMock = vi.hoisted(() => vi.fn());
const executeWorkflowMock = vi.hoisted(() => vi.fn());

vi.mock('./workflows', () => ({ getWorkflow: getWorkflowMock }));
vi.mock('./run-log', () => ({ startRunLog: startRunLogMock }));
vi.mock('./executor', () => ({ executeWorkflow: executeWorkflowMock }));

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
	getWorkflowMock.mockReset();
	startRunLogMock.mockReset();
	executeWorkflowMock.mockReset();
});

describe('fireHook', () => {
	it('runs the hook workflow with run_id injected and finishes the logger as done', async () => {
		getWorkflowMock.mockResolvedValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] });
		const finish = vi.fn();
		startRunLogMock.mockReturnValue({ runId: 'hook-run', log: vi.fn(), finish });
		executeWorkflowMock.mockImplementation(async function* () {});

		await fireHook('h', 'parent-run-id', settings);

		expect(getWorkflowMock).toHaveBeenCalledWith('h');
		expect(executeWorkflowMock).toHaveBeenCalled();
		const callArgs = executeWorkflowMock.mock.calls[0];
		expect(callArgs[4]).toEqual({ run_id: 'parent-run-id' });
		expect(finish).toHaveBeenCalledWith('done');
	});

	it('finishes as error when the hook throws', async () => {
		getWorkflowMock.mockResolvedValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] });
		const finish = vi.fn();
		startRunLogMock.mockReturnValue({ runId: 'hook-run', log: vi.fn(), finish });
		executeWorkflowMock.mockImplementation(async function* () {
			throw new Error('boom');
		});
		await fireHook('h', 'p', settings);
		expect(finish).toHaveBeenCalledWith('error');
	});

	it('returns silently when the hook workflow is missing', async () => {
		getWorkflowMock.mockResolvedValue(null);
		await fireHook('missing', 'p', settings);
		expect(executeWorkflowMock).not.toHaveBeenCalled();
		expect(startRunLogMock).not.toHaveBeenCalled();
	});
});
