import { describe, expect, it, vi } from 'vitest'

const appHandle = vi.hoisted(() => ({
	recoverInterruptedWorkItems: vi.fn(() => []),
	listScheduledTasks: vi.fn(() => []),
	listRunningWorkItems: vi.fn(() => []),
	claimNextWorkItem: vi.fn(() => null),
}))
const isAgentBusyMock = vi.hoisted(() => vi.fn(() => false))

vi.mock('./app-db', () => ({
	getAppHandle: () => appHandle,
}))

vi.mock('./task-pipelines', () => ({
	listPipelines: vi.fn(() => []),
	getPipeline: vi.fn(() => null),
	listTasks: vi.fn(() => []),
}))

vi.mock('./pipeline-executor', () => ({
	executePipeline: vi.fn(async function* () {}),
}))

vi.mock('./settings', () => ({
	loadSettings: vi.fn(async () => ({ defaultModel: 'test-model' })),
}))

vi.mock('./agent-busy', () => ({
	isAgentBusy: isAgentBusyMock,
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

const { ensureSchedulerStarted, readSchedulerRuntimeState } = await import('./scheduler')

describe('pipeline scheduler', () => {
	it('pumps queued work even when the agent is busy', async () => {
		isAgentBusyMock.mockReturnValue(true)
		await ensureSchedulerStarted()
		await Promise.resolve()

		expect(appHandle.claimNextWorkItem).toHaveBeenCalled()
		expect(readSchedulerRuntimeState()).toMatchObject({
			started: true,
			pumping: false,
			pumpingStartedAt: null,
			runningPipelineIds: [],
		})
	})
})
