import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TaskRunInput, TaskRunPatch, WorkItem } from "../core/app-db"
import type { TaskDefinition } from "$lib/types/task"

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
	getActiveWorkItemForSchedule: vi.fn(),
	getActiveWorkItemForTask: vi.fn(),
	ensureScheduledTaskState: vi.fn(),
	enqueueWorkItem: vi.fn(),
	upsertScheduledTask: vi.fn(),
	setScheduledTaskEnabled: vi.fn(),
	createTaskRun: vi.fn(),
	updateTaskRun: vi.fn(),
	getTaskRun: vi.fn(),
	listTaskRunSteps: vi.fn(),
	recoverInterruptedTaskRuns: vi.fn(),
}))
const isAgentBusyMock = vi.hoisted(() => vi.fn())
const getTaskMock = vi.hoisted(() => vi.fn())
const listTasksMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())
const pumpRunMock = vi.hoisted(() => vi.fn())
const startRunLogMock = vi.hoisted(() => vi.fn())
const fireHookMock = vi.hoisted(() => vi.fn())

vi.mock("../core/app-db", () => ({
	getAppHandle: () => appHandle,
}))

vi.mock("../tasks/definitions", () => ({
	listTasks: listTasksMock,
	getTask: getTaskMock,
}))

vi.mock("../tasks/runner", () => ({
	pumpRun: pumpRunMock,
}))

vi.mock("../core/settings", () => ({
	loadSettings: loadSettingsMock,
}))

vi.mock("../core/agent-busy", () => ({
	isAgentBusy: isAgentBusyMock,
}))

vi.mock("../observability/run-logs", () => ({
	startRunLog: startRunLogMock,
}))

vi.mock("../tasks/post-run-hook", () => ({
	fireHook: fireHookMock,
}))

const task: TaskDefinition = {
	id: "daily-research",
	name: "Daily Research",
	enabled: true,
	schedule: null,
	steps: [],
}

function workItem(overrides: Partial<WorkItem> = {}): WorkItem {
	return {
		id: "work-1",
		scheduleId: "task:daily-research:queue",
		taskId: "daily-research",
		runAsUserId: "user-1",
		title: "Queued research",
		inputs: { symbol: "EXAMPLE.US" },
		dedupeKey: null,
		priority: 0,
		runMode: "balanced",
		status: "claimed",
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
	appHandle.getActiveWorkItemForSchedule.mockReturnValue(null)
	appHandle.getActiveWorkItemForTask.mockReturnValue(null)
	appHandle.ensureScheduledTaskState.mockReturnValue({ status: "idle" })
	appHandle.enqueueWorkItem.mockReturnValue(workItem())
	appHandle.upsertScheduledTask.mockReturnValue(undefined)
	appHandle.setScheduledTaskEnabled.mockReturnValue(undefined)
	appHandle.createTaskRun.mockImplementation((input: TaskRunInput) => ({
		id: input.id,
		taskId: input.taskId,
		mode: input.mode,
		runAsUserId: input.runAsUserId,
		error: null,
	}))
	appHandle.updateTaskRun.mockImplementation((id: string, patch: TaskRunPatch) => ({
		id,
		...patch,
		error: patch.error ?? null,
	}))
	appHandle.getTaskRun.mockReturnValue(null)
	appHandle.listTaskRunSteps.mockReturnValue([])
	appHandle.recoverInterruptedTaskRuns.mockReturnValue([])
	isAgentBusyMock.mockReturnValue(false)
	getTaskMock.mockReturnValue(null)
	listTasksMock.mockReturnValue([])
	loadSettingsMock.mockResolvedValue({ defaultModel: "test-model" })
	pumpRunMock.mockResolvedValue("done")
	fireHookMock.mockReset()
	startRunLogMock.mockImplementation((_runKey: string, _taskName: string, runId = "run") => ({
		runId: String(runId),
		runDir: "/tmp/run",
		log: vi.fn(),
		stepLogPath: vi.fn(),
		flush: vi.fn(() => Promise.resolve()),
		finish: vi.fn(() => Promise.resolve()),
	}))
}

async function loadScheduler() {
	const scheduler = await import("./scheduler")
	return scheduler
}

async function settleScheduler() {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
	resetMocks()
})

describe("task scheduler", () => {
	it("pumps queued work even when the agent is busy", async () => {
		isAgentBusyMock.mockReturnValue(true)
		const { ensureSchedulerStarted, readSchedulerRuntimeState } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.claimNextWorkItem).toHaveBeenCalled()
		expect(readSchedulerRuntimeState()).toMatchObject({
			started: true,
			pumping: false,
			pumpingStartedAt: null,
			runningTaskIds: [],
		})
	})

	it("recovers interrupted durable task runs on startup", async () => {
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledTimes(1)
		expect(appHandle.recoverInterruptedTaskRuns).toHaveBeenCalledTimes(1)
	})

	it("propagates init errors, leaves runtime state honest, and allows retry", async () => {
		appHandle.recoverInterruptedWorkItems.mockImplementationOnce(() => {
			throw new Error("disk full")
		})
		const { ensureSchedulerStarted, readSchedulerRuntimeState } = await loadScheduler()

		await expect(ensureSchedulerStarted()).rejects.toThrow(/disk full/)
		expect(readSchedulerRuntimeState()).toMatchObject({
			started: false,
			starting: false,
			lastStartError: "disk full",
		})

		// Subsequent call should retry (not short-circuit) and succeed cleanly.
		await ensureSchedulerStarted()
		await settleScheduler()
		expect(readSchedulerRuntimeState()).toMatchObject({
			started: true,
			lastStartError: null,
		})
		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledTimes(2)
	})

	it("single-flights concurrent ensureSchedulerStarted calls during init", async () => {
		const { ensureSchedulerStarted } = await loadScheduler()
		// Two concurrent calls during bootstrap — both should resolve and only
		// trigger one round of recovery work.
		await Promise.all([ensureSchedulerStarted(), ensureSchedulerStarted()])
		await settleScheduler()
		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledTimes(1)
		expect(appHandle.recoverInterruptedTaskRuns).toHaveBeenCalledTimes(1)
	})

	it("creates a durable queued task run for queued work items", async () => {
		const item = workItem()
		getTaskMock.mockReturnValue(task)
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getTaskRun.mockReturnValueOnce(null).mockReturnValue({ id: "work-1", error: null })
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(startRunLogMock).toHaveBeenCalledWith("task:daily-research", "Daily Research", "work-1")
		expect(appHandle.createTaskRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "work-1",
				taskId: "daily-research",
				taskHash: expect.stringMatching(/^sha256:/) as unknown as string,
				mode: "queued",
				runAsUserId: "user-1",
				title: "Queued research",
				inputs: { symbol: "EXAMPLE.US" },
				workItemId: "work-1",
			}),
		)
		expect(pumpRunMock).toHaveBeenCalledWith(
			"work-1",
			task,
			expect.objectContaining({ defaultModel: "test-model" }),
			expect.objectContaining({ abort: expect.any(AbortController) as unknown as AbortController }),
			expect.objectContaining({ runId: "work-1" }),
			expect.any(Function),
			expect.objectContaining({
				runMode: "balanced",
				initialOutputs: { symbol: "EXAMPLE.US" },
				durableTaskRunId: "work-1",
				ignoreAgentIdle: false,
			}),
		)
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("work-1", "done", null)
	})

	it("marks queued work as failed when the durable run fails", async () => {
		const item = workItem({ id: "work-2" })
		getTaskMock.mockReturnValue(task)
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.createTaskRun.mockReturnValue({ id: "work-2" })
		appHandle.getTaskRun.mockReturnValueOnce(null).mockReturnValue({ id: "work-2", error: "Step failed" })
		pumpRunMock.mockResolvedValue("error")
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("work-2", "error", "Step failed")
		expect(appHandle.updateScheduledTaskState).toHaveBeenCalledWith(
			"task:daily-research:queue",
			expect.objectContaining({
				lastError: "Step failed",
				consecutiveFailures: 1,
			}),
			expect.any(Number),
		)
	})

	it("marks queued work as cancelled without failure backoff when the pump is aborted", async () => {
		const item = workItem({ id: "work-cancelled", scheduleId: "task:daily-research:stale" })
		getTaskMock.mockReturnValue({
			...task,
			schedulePolicy: { staleAfterSeconds: 3600, runWhen: "idle" },
		})
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.createTaskRun.mockReturnValue({ id: "work-cancelled" })
		appHandle.getTaskRun
			.mockReturnValueOnce(null)
			.mockReturnValue({ id: "work-cancelled", error: "Scheduled run cancelled" })
		appHandle.getScheduledTaskState.mockReturnValue({ consecutiveFailures: 2 })
		appHandle.getScheduledTask.mockReturnValue({
			id: "task:daily-research:stale",
			taskId: "daily-research",
			runAsUserId: "user-1",
			trigger: { type: "stale_after", seconds: 3600 },
			policy: { runWhen: "idle" },
			enabled: true,
		})
		pumpRunMock.mockResolvedValue("cancelled")
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("work-cancelled", "cancelled", "Scheduled run cancelled")
		expect(appHandle.updateScheduledTaskState).toHaveBeenCalledWith(
			"task:daily-research:stale",
			expect.objectContaining({
				status: "idle",
				consecutiveFailures: 2,
				lastError: "Scheduled run cancelled",
				nextEligibleAt: expect.any(Number) as unknown as number,
			}),
			expect.any(Number),
		)
	})

	it("runs manually queued work items as manual durable task runs", async () => {
		const item = workItem({
			id: "manual-run",
			scheduleId: "task:daily-research:manual",
			title: "Daily Research",
			runMode: "deep",
		})
		getTaskMock.mockReturnValue(task)
		loadSettingsMock.mockResolvedValue({ defaultModel: "test-model", postRunHook: { taskId: "soul-update" } })
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getTaskRun.mockReturnValueOnce(null).mockReturnValue({ id: "manual-run", error: null })
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(appHandle.createTaskRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "manual-run",
				taskId: "daily-research",
				mode: "manual",
				triggeringUserId: "user-1",
				runAsUserId: "user-1",
				title: "Daily Research",
				workItemId: "manual-run",
			}),
		)
		expect(pumpRunMock).toHaveBeenCalledWith(
			"manual-run",
			task,
			expect.objectContaining({ defaultModel: "test-model" }),
			expect.any(Object),
			expect.any(Object),
			expect.any(Function),
			expect.objectContaining({ runMode: "deep", ignoreAgentIdle: true }),
		)
		expect(fireHookMock).not.toHaveBeenCalled()
	})

	it("queues the post-run hook after scheduled work finishes", async () => {
		const item = workItem({ id: "scheduled-run", scheduleId: "task:daily-research:cron" })
		getTaskMock.mockReturnValue({ ...task, schedule: "0 * * * *" })
		loadSettingsMock.mockResolvedValue({ defaultModel: "test-model", postRunHook: { taskId: "soul-update" } })
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getTaskRun.mockReturnValueOnce(null).mockReturnValue({ id: "scheduled-run", error: null })
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(fireHookMock).toHaveBeenCalledWith("soul-update", "scheduled-run")
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("scheduled-run", "done", null)
	})

	it("fails a resumed queued run when the task definition changed after it started", async () => {
		const item = workItem({ id: "resume-work" })
		getTaskMock.mockReturnValue({
			...task,
			steps: [{ id: "new-step", type: "shell", config: { command: "echo changed" } }],
		})
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getTaskRun.mockReturnValue({
			id: "resume-work",
			taskHash: "sha256:previous",
			startedAt: 1234,
			error: null,
		})
		appHandle.listTaskRunSteps.mockReturnValue([{ stepId: "old-step", status: "succeeded" }])
		const { ensureSchedulerStarted } = await loadScheduler()

		await ensureSchedulerStarted()
		await settleScheduler()

		expect(pumpRunMock).not.toHaveBeenCalled()
		expect(appHandle.updateTaskRun).toHaveBeenCalledWith(
			"resume-work",
			expect.objectContaining({
				status: "failed",
				currentStepId: null,
				error: "Task definition changed since this run started; cannot resume automatically",
			}),
		)
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith(
			"resume-work",
			"error",
			"Task definition changed since this run started; cannot resume automatically",
		)
	})
})
