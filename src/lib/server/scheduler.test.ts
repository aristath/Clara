import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkItem } from './app-db'
import type { PipelineDefinition } from '$lib/types/task-pipeline'

const appHandle = vi.hoisted(() => ({
	recoverInterruptedWorkItems: vi.fn(),
	listScheduledTasks: vi.fn(),
	listRunningWorkItems: vi.fn(),
	claimNextWorkItem: vi.fn(),
	markWorkItemRunning: vi.fn(),
	finishWorkItem: vi.fn(),
	updateScheduledTaskState: vi.fn(),
	getScheduledTask: vi.fn(),
	getScheduledTaskState: vi.fn(),
	getActiveWorkItemForTask: vi.fn(),
	ensureScheduledTaskState: vi.fn(),
	enqueueWorkItem: vi.fn(),
	upsertScheduledTask: vi.fn(),
	setScheduledTaskEnabled: vi.fn(),
	createTaskRun: vi.fn(),
	getTaskRun: vi.fn(),
	recoverInterruptedTaskRuns: vi.fn(),
}))
const isAgentBusyMock = vi.hoisted(() => vi.fn())
const getPipelineMock = vi.hoisted(() => vi.fn())
const listPipelinesMock = vi.hoisted(() => vi.fn())
const listTasksMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())
const pumpRunMock = vi.hoisted(() => vi.fn())
const startRunLogMock = vi.hoisted(() => vi.fn())

vi.mock('./app-db', () => ({
	getAppHandle: () => appHandle,
}))

vi.mock('./task-pipelines', () => ({
	listPipelines: listPipelinesMock,
	getPipeline: getPipelineMock,
	listTasks: listTasksMock,
}))

vi.mock('./run-pump', () => ({
	pumpRun: pumpRunMock,
}))

vi.mock('./settings', () => ({
	loadSettings: loadSettingsMock,
}))

vi.mock('./agent-busy', () => ({
	isAgentBusy: isAgentBusyMock,
}))

vi.mock('./run-log', () => ({
	startRunLog: startRunLogMock,
}))

vi.mock('./post-run-hook', () => ({
	fireHook: vi.fn(),
}))

const pipeline: PipelineDefinition = {
	id: 'daily-research',
	name: 'Daily Research',
	enabled: true,
	schedule: null,
	steps: [],
}

function workItem(overrides: Partial<WorkItem> = {}): WorkItem {
	return {
		id: 'work-1',
		taskId: 'pipeline:daily-research:queue',
		pipelineId: 'daily-research',
		runAsUserId: 'user-1',
		title: 'Queued research',
		inputs: { symbol: 'EXAMPLE.US' },
		dedupeKey: null,
		priority: 0,
		status: 'claimed',
		eligibleAt: 1000,
		claimedAt: 1100,
		startedAt: null,
		finishedAt: null,
		error: null,
		createdAt: 1000,
		updatedAt: 1100,
		...overrides,
	}
}

function resetMocks() {
	vi.resetModules()
	vi.clearAllMocks()
	appHandle.recoverInterruptedWorkItems.mockReturnValue([])
	appHandle.listScheduledTasks.mockReturnValue([])
	appHandle.listRunningWorkItems.mockReturnValue([])
	appHandle.claimNextWorkItem.mockReturnValue(null)
	appHandle.markWorkItemRunning.mockReturnValue(null)
	appHandle.finishWorkItem.mockReturnValue(null)
	appHandle.updateScheduledTaskState.mockReturnValue(null)
	appHandle.getScheduledTask.mockReturnValue(null)
	appHandle.getScheduledTaskState.mockReturnValue(null)
	appHandle.getActiveWorkItemForTask.mockReturnValue(null)
	appHandle.ensureScheduledTaskState.mockReturnValue({ status: 'idle' })
	appHandle.enqueueWorkItem.mockReturnValue(workItem())
	appHandle.upsertScheduledTask.mockReturnValue(undefined)
	appHandle.setScheduledTaskEnabled.mockReturnValue(undefined)
	appHandle.createTaskRun.mockImplementation((input) => ({
		id: input.id,
		taskId: input.taskId,
		mode: input.mode,
		runAsUserId: input.runAsUserId,
		error: null,
	}))
	appHandle.getTaskRun.mockReturnValue(null)
	appHandle.recoverInterruptedTaskRuns.mockReturnValue([])
	isAgentBusyMock.mockReturnValue(false)
	getPipelineMock.mockReturnValue(null)
	listPipelinesMock.mockReturnValue([])
	listTasksMock.mockReturnValue([])
	loadSettingsMock.mockResolvedValue({ defaultModel: 'test-model' })
	pumpRunMock.mockResolvedValue('done')
	startRunLogMock.mockImplementation((_runKey, _pipelineName, runId = 'run') => ({
		runId,
		runDir: '/tmp/run',
		log: vi.fn(),
		stepLogPath: vi.fn(),
		flush: vi.fn(async () => {}),
		finish: vi.fn(async () => {}),
	}))
}

async function loadScheduler() {
	const scheduler = await import('./scheduler')
	return scheduler
}

async function settleScheduler() {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
	resetMocks()
})

describe('pipeline scheduler', () => {
	it('pumps queued work even when the agent is busy', async () => {
		isAgentBusyMock.mockReturnValue(true)
		const { ensureSchedulerStarted, readSchedulerRuntimeState } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.claimNextWorkItem).toHaveBeenCalled()
		expect(readSchedulerRuntimeState()).toMatchObject({
			started: true,
			pumping: false,
			pumpingStartedAt: null,
			runningPipelineIds: [],
		})
	})

	it('recovers interrupted durable task runs on startup', async () => {
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledTimes(1)
		expect(appHandle.recoverInterruptedTaskRuns).toHaveBeenCalledTimes(1)
	})

	it('creates a durable queued task run for queued work items', async () => {
		const item = workItem()
		getPipelineMock.mockReturnValue(pipeline)
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getTaskRun.mockReturnValue({ id: 'work-1', error: null })
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(startRunLogMock).toHaveBeenCalledWith('pipeline:daily-research', 'Daily Research', 'work-1')
		expect(appHandle.createTaskRun).toHaveBeenCalledWith(expect.objectContaining({
			id: 'work-1',
			taskId: 'daily-research',
			mode: 'queued',
			runAsUserId: 'user-1',
			title: 'Queued research',
			inputs: { symbol: 'EXAMPLE.US' },
			workItemId: 'work-1',
		}))
		expect(pumpRunMock).toHaveBeenCalledWith(
			'pipeline:daily-research',
			pipeline,
			[],
			expect.objectContaining({ defaultModel: 'test-model' }),
			expect.objectContaining({ abort: expect.any(AbortController) }),
			expect.objectContaining({ runId: 'work-1' }),
			expect.any(Function),
			expect.objectContaining({
				runMode: 'balanced',
				initialOutputs: { symbol: 'EXAMPLE.US' },
				durableTaskRunId: 'work-1',
			}),
		)
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith('work-1', 'done', null)
	})

	it('marks queued work as failed when the durable run fails', async () => {
		const item = workItem({ id: 'work-2' })
		getPipelineMock.mockReturnValue(pipeline)
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.createTaskRun.mockReturnValue({ id: 'work-2' })
		appHandle.getTaskRun.mockReturnValue({ id: 'work-2', error: 'Step failed' })
		pumpRunMock.mockResolvedValue('error')
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.finishWorkItem).toHaveBeenCalledWith('work-2', 'error', 'Step failed')
		expect(appHandle.updateScheduledTaskState).toHaveBeenCalledWith(
			'pipeline:daily-research:queue',
			expect.objectContaining({
				lastError: 'Step failed',
				consecutiveFailures: 1,
			}),
			expect.any(Number),
		)
	})
})
