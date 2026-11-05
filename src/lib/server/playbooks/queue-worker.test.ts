import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { WorkItem } from "../core/app-store"
import type { PlaybookDefinition } from "$lib/types/playbook"

const appHandle = vi.hoisted(() => ({
	recoverInterruptedWorkItems: vi.fn(),
	hasRunningWorkItems: vi.fn(() => false),
	listRunningWorkItems: vi.fn(),
	claimQueuedExecution: vi.fn(),
	markWorkItemRunning: vi.fn(),
	finishWorkItem: vi.fn(),
	getActiveWorkItemForPlaybook: vi.fn(),
	enqueueWorkItem: vi.fn(),
	prepareQueuedExecution: vi.fn(),
	finishQueuedExecution: vi.fn(),
	recoverInterruptedPlaybookRuns: vi.fn(),
}))
const isAgentBusyMock = vi.hoisted(() => vi.fn())
const getPlaybookMock = vi.hoisted(() => vi.fn())
const listPlaybooksMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())
const pumpRunMock = vi.hoisted(() => vi.fn())

vi.mock("../core/app-store", () => ({
	getAppHandle: () => appHandle,
}))

vi.mock("../playbooks/definitions", () => ({
	listPlaybooks: listPlaybooksMock,
	getPlaybook: getPlaybookMock,
}))

vi.mock("../playbooks/runner", () => ({
	pumpRun: pumpRunMock,
}))

vi.mock("../core/settings", () => ({
	loadSettings: loadSettingsMock,
}))

vi.mock("../core/agent-busy", () => ({
	isAgentBusy: isAgentBusyMock,
}))

const playbook: PlaybookDefinition = {
	id: "daily-research",
	name: "Daily Research",
	enabled: true,
	schedule: null,
	steps: [],
}

function workItem(overrides: Partial<WorkItem> = {}): WorkItem {
	return {
		id: "work-1",
		scheduleId: "playbook:daily-research:queue",
		playbookId: "daily-research",
		runAsUserId: "user-1",
		title: "Queued research",
		inputs: { symbol: "AIR.EU" },
		dedupeKey: null,
		priority: 0,
		reasoningEffort: "medium",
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
	appHandle.listRunningWorkItems.mockReturnValue([])
	appHandle.claimQueuedExecution.mockReturnValue({ item: null })
	appHandle.markWorkItemRunning.mockReturnValue(null)
	appHandle.finishWorkItem.mockReturnValue(null)
	appHandle.getActiveWorkItemForPlaybook.mockReturnValue(null)
	appHandle.enqueueWorkItem.mockReturnValue(workItem())
	appHandle.prepareQueuedExecution.mockImplementation((id: string) => ({ run: { id, reasoningEffort: "medium" } }))
	appHandle.finishQueuedExecution.mockReturnValue(null)
	loadSettingsMock.mockResolvedValue({ defaultModel: "test-model" })
	pumpRunMock.mockResolvedValue("done")
}

async function loadQueueWorker() {
	const worker = await import("./queue-worker")
	return worker
}

async function settleQueueWorker() {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

beforeEach(() => {
	resetMocks()
})
afterEach(() => {
	vi.restoreAllMocks()
})
it("does not register timers or enqueue work from legacy scheduling metadata", async () => {
	listPlaybooksMock.mockReturnValue([
		{ ...playbook, enabled: true, schedule: "* * * * *", schedulePolicy: { staleAfterSeconds: 1 } },
	])
	const interval = vi.spyOn(globalThis, "setInterval")
	const worker = await loadQueueWorker()
	await worker.ensurePlaybookQueueStarted()
	await settleQueueWorker()
	expect(listPlaybooksMock).not.toHaveBeenCalled()
	expect(appHandle.enqueueWorkItem).not.toHaveBeenCalled()
	expect(interval).not.toHaveBeenCalled()
})

it("quiesces the restored playbook queue worker before Core shutdown drains work", async () => {
	const worker = await loadQueueWorker()
	await worker.ensurePlaybookQueueStarted()
	await settleQueueWorker()
	await worker.stopPlaybookQueue()
	appHandle.claimQueuedExecution.mockClear()
	worker.wakePlaybookQueue()
	await worker.ensurePlaybookQueueStarted()
	await settleQueueWorker()
	expect(appHandle.claimQueuedExecution).not.toHaveBeenCalled()
	expect(worker.readPlaybookQueueRuntimeState()).toMatchObject({ started: false, pumping: false })
})

it("retains accepted running work for recovery when Core shuts down", async () => {
	const item = workItem({ id: "shutdown-work" })
	getPlaybookMock.mockReturnValue(playbook)
	appHandle.claimQueuedExecution.mockReturnValueOnce({ item }).mockReturnValue({ item: null })
	appHandle.markWorkItemRunning.mockReturnValue(item)
	pumpRunMock.mockImplementation(
		(_id: string, _playbook: unknown, _settings: unknown, entry: { abort: AbortController }) =>
			new Promise<string>((resolve) => {
				entry.abort.signal.addEventListener("abort", () => resolve("cancelled"), { once: true })
			}),
	)
	const worker = await loadQueueWorker()
	await worker.ensurePlaybookQueueStarted()
	await settleQueueWorker()
	await worker.stopPlaybookQueue()
	expect(appHandle.finishWorkItem).not.toHaveBeenCalled()
})

describe("playbook queue worker", () => {
	it("pumps queued work even when the agent is busy", async () => {
		isAgentBusyMock.mockReturnValue(true)
		const { ensurePlaybookQueueStarted, readPlaybookQueueRuntimeState } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(appHandle.claimQueuedExecution).toHaveBeenCalled()
		expect(readPlaybookQueueRuntimeState()).toMatchObject({
			started: true,
			pumping: false,
			pumpingStartedAt: null,
			runningPlaybookIds: [],
		})
	})

	it("recovers interrupted durable playbook runs on startup", async () => {
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledTimes(1)
		expect(appHandle.recoverInterruptedPlaybookRuns).toHaveBeenCalledTimes(1)
	})

	it("retries a failed wake-up read without throwing back to the admission caller", async () => {
		const worker = await loadQueueWorker()
		await worker.ensurePlaybookQueueStarted()
		await settleQueueWorker()
		const timer = vi.spyOn(globalThis, "setTimeout")
		vi.spyOn(console, "error").mockImplementation(() => undefined)
		appHandle.claimQueuedExecution.mockClear()
		appHandle.claimQueuedExecution.mockImplementationOnce(() => {
			throw new Error("native worker temporarily unavailable")
		})
		expect(() => worker.wakePlaybookQueue()).not.toThrow()
		await settleQueueWorker()
		expect(appHandle.claimQueuedExecution).toHaveBeenCalledOnce()
		const retry = timer.mock.calls.find(([, delay]) => delay === 5000)?.[0]
		expect(retry).toBeTypeOf("function")
		;(retry as () => void)()
		await settleQueueWorker()
		expect(appHandle.claimQueuedExecution).toHaveBeenCalledTimes(2)
		await worker.stopPlaybookQueue()
	})

	it("propagates init errors, leaves runtime state honest, and allows retry", async () => {
		appHandle.recoverInterruptedWorkItems.mockImplementationOnce(() => {
			throw new Error("disk full")
		})
		const { ensurePlaybookQueueStarted, readPlaybookQueueRuntimeState } = await loadQueueWorker()

		await expect(ensurePlaybookQueueStarted()).rejects.toThrow(/disk full/)
		expect(readPlaybookQueueRuntimeState()).toMatchObject({
			started: false,
			starting: false,
			lastStartError: "disk full",
		})

		// Subsequent call should retry (not short-circuit) and succeed cleanly.
		await ensurePlaybookQueueStarted()
		await settleQueueWorker()
		expect(readPlaybookQueueRuntimeState()).toMatchObject({
			started: true,
			lastStartError: null,
		})
		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledTimes(2)
	})

	it("single-flights concurrent ensurePlaybookQueueStarted calls during init", async () => {
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()
		// Two concurrent calls during bootstrap — both should resolve and only
		// trigger one round of recovery work.
		await Promise.all([ensurePlaybookQueueStarted(), ensurePlaybookQueueStarted()])
		await settleQueueWorker()
		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledTimes(1)
		expect(appHandle.recoverInterruptedPlaybookRuns).toHaveBeenCalledTimes(1)
	})

	it("passes the native prepared run to the host and completes through its owner", async () => {
		const item = workItem()
		getPlaybookMock.mockReturnValue(playbook)
		appHandle.claimQueuedExecution.mockReturnValueOnce({ item }).mockReturnValue({ item: null })
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.prepareQueuedExecution.mockReturnValue({ run: { id: item.id, reasoningEffort: "high" } })
		const worker = await loadQueueWorker()
		await worker.ensurePlaybookQueueStarted()
		await settleQueueWorker()
		expect(appHandle.prepareQueuedExecution).toHaveBeenCalledWith(
			item.id,
			expect.objectContaining({
				id: playbook.id,
				name: playbook.name,
				hash: expect.stringMatching(/^sha256:/) as unknown,
			}),
			"test-model",
		)
		expect(pumpRunMock).toHaveBeenCalledWith(
			item.id,
			playbook,
			expect.anything(),
			expect.anything(),
			expect.any(Function),
			expect.objectContaining({
				reasoningEffort: "high",
				initialOutputs: item.inputs,
				durablePlaybookRunId: item.id,
				ignoreAgentIdle: true,
			}),
		)
		expect(appHandle.finishQueuedExecution).toHaveBeenCalledWith(item.id, "done")
	})
})

it("retains queue startup through a native disconnect before recovery begins", async () => {
	const worker = await loadQueueWorker()
	const interpreter = await import("./interpretation-engine")
	const { GoTransportError } = await import("../core/go-engine")
	const query = vi.spyOn(interpreter, "interpretationCall").mockImplementationOnce(() => {
		throw new GoTransportError("native starting")
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	vi.useFakeTimers()
	try {
		const starting = worker.ensurePlaybookQueueStarted()
		await vi.advanceTimersByTimeAsync(3500)
		await starting
		expect(appHandle.recoverInterruptedWorkItems).toHaveBeenCalledOnce()
		expect(appHandle.recoverInterruptedPlaybookRuns).toHaveBeenCalledOnce()
		expect(worker.readPlaybookQueueRuntimeState()).toMatchObject({ started: true, lastStartError: null })
		await worker.stopPlaybookQueue()
	} finally {
		query.mockRestore()
		warning.mockRestore()
		vi.useRealTimers()
	}
})
