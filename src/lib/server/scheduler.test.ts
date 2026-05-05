import { describe, expect, it, vi } from 'vitest'

const appHandle = vi.hoisted(() => ({
	recoverInterruptedWorkItems: vi.fn(() => []),
	listScheduledTasks: vi.fn(() => []),
	listRunningWorkItems: vi.fn(() => []),
	claimNextWorkItem: vi.fn(() => null),
}))

vi.mock('./app-db', () => ({
	getAppHandle: () => appHandle,
}))

vi.mock('./workflows', () => ({
	listWorkflows: vi.fn(async () => []),
	getWorkflow: vi.fn(async () => null),
}))

vi.mock('./task-pipelines', () => ({
	listPipelines: vi.fn(() => []),
	getPipeline: vi.fn(() => null),
	listTasks: vi.fn(() => []),
}))

vi.mock('./pipeline-executor', () => ({
	pipelineToWorkflow: vi.fn(),
}))

vi.mock('./settings', () => ({
	loadSettings: vi.fn(async () => ({ defaultModel: 'test-model' })),
}))

vi.mock('./executor', () => ({
	executeWorkflow: vi.fn(async function* () {}),
}))

vi.mock('./run-log', () => ({
	startRunLog: vi.fn(() => ({
		runId: 'run',
		runDir: '/tmp/run',
		log: vi.fn(),
		stepLogPath: vi.fn(),
		flush: vi.fn(async () => {}),
		finish: vi.fn(async () => {}),
	})),
}))

vi.mock('./post-run-hook', () => ({
	fireHook: vi.fn(),
}))

const { ensureWorkflowSchedulerStarted, readSchedulerRuntimeState } = await import('./scheduler')

describe('workflow scheduler', () => {
	it('does not leave a completed empty pump marked as active', async () => {
		await ensureWorkflowSchedulerStarted()
		await Promise.resolve()

		expect(appHandle.claimNextWorkItem).toHaveBeenCalled()
		expect(readSchedulerRuntimeState()).toMatchObject({
			started: true,
			pumping: false,
			pumpingStartedAt: null,
			runningWorkflowIds: [],
		})
	})
})
