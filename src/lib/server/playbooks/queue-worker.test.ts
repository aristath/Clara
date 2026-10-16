import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PlaybookRunInput, PlaybookRunPatch, WorkItem } from "../core/app-store"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { playbookContentHash } from "./hash"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { folderToPlaybookDefinition } from "./loader"

const appHandle = vi.hoisted(() => ({
	recoverInterruptedWorkItems: vi.fn(),
	hasRunningWorkItems: vi.fn(() => false),
	listRunningWorkItems: vi.fn(),
	claimNextWorkItem: vi.fn(),
	markWorkItemRunning: vi.fn(),
	finishWorkItem: vi.fn(),
	getActiveWorkItemForPlaybook: vi.fn(),
	enqueueWorkItem: vi.fn(),
	createPlaybookRun: vi.fn(),
	updatePlaybookRun: vi.fn(),
	getPlaybookRun: vi.fn(),
	listPlaybookRunSteps: vi.fn(),
	recoverInterruptedPlaybookRuns: vi.fn(),
}))
const isAgentBusyMock = vi.hoisted(() => vi.fn())
const getPlaybookMock = vi.hoisted(() => vi.fn())
const listPlaybooksMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())
const pumpRunMock = vi.hoisted(() => vi.fn())
const startRunLogMock = vi.hoisted(() => vi.fn())
const fireHookMock = vi.hoisted(() => vi.fn())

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

vi.mock("../observability/run-logs", () => ({
	startRunLog: startRunLogMock,
}))

vi.mock("../playbooks/post-run-hook", () => ({
	fireHook: fireHookMock,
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
	appHandle.claimNextWorkItem.mockReturnValue(null)
	appHandle.markWorkItemRunning.mockReturnValue(null)
	appHandle.finishWorkItem.mockReturnValue(null)
	appHandle.getActiveWorkItemForPlaybook.mockReturnValue(null)
	appHandle.enqueueWorkItem.mockReturnValue(workItem())
	appHandle.createPlaybookRun.mockImplementation((input: PlaybookRunInput) => ({
		id: input.id,
		playbookId: input.playbookId,
		mode: input.mode,
		reasoningEffort: input.reasoningEffort ?? null,
		runAsUserId: input.runAsUserId,
		error: null,
	}))
	appHandle.updatePlaybookRun.mockImplementation((id: string, patch: PlaybookRunPatch) => ({
		id,
		...patch,
		error: patch.error ?? null,
	}))
	appHandle.getPlaybookRun.mockReturnValue(null)
	appHandle.listPlaybookRunSteps.mockReturnValue([])
	appHandle.recoverInterruptedPlaybookRuns.mockReturnValue([])
	isAgentBusyMock.mockReturnValue(false)
	getPlaybookMock.mockReturnValue(null)
	listPlaybooksMock.mockReturnValue([])
	loadSettingsMock.mockResolvedValue({ defaultModel: "test-model" })
	pumpRunMock.mockResolvedValue("done")
	fireHookMock.mockReset()
	startRunLogMock.mockImplementation((_runKey: string, _playbookName: string, runId = "run") => ({
		runId: String(runId),
		runDir: "/tmp/run",
		log: vi.fn(),
		stepLogPath: vi.fn(),
		flush: vi.fn(() => Promise.resolve()),
		finish: vi.fn(() => Promise.resolve()),
	}))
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
	appHandle.claimNextWorkItem.mockClear()
	worker.wakePlaybookQueue()
	await worker.ensurePlaybookQueueStarted()
	await settleQueueWorker()
	expect(appHandle.claimNextWorkItem).not.toHaveBeenCalled()
	expect(worker.readPlaybookQueueRuntimeState()).toMatchObject({ started: false, pumping: false })
})

it("retains accepted running work for recovery when Core shuts down", async () => {
	const item = workItem({ id: "shutdown-work" })
	getPlaybookMock.mockReturnValue(playbook)
	appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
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

		expect(appHandle.claimNextWorkItem).toHaveBeenCalled()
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

	it("creates a durable queued playbook run for queued work items", async () => {
		const item = workItem()
		getPlaybookMock.mockReturnValue(playbook)
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getPlaybookRun.mockReturnValueOnce(null).mockReturnValue({ id: "work-1", error: null })
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(startRunLogMock).toHaveBeenCalledWith("playbook:daily-research", "Daily Research", "work-1")
		expect(appHandle.createPlaybookRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "work-1",
				playbookId: "daily-research",
				playbookHash: expect.stringMatching(/^sha256:/) as unknown as string,
				mode: "queued",
				runAsUserId: "user-1",
				title: "Queued research",
				inputs: { symbol: "AIR.EU" },
				workItemId: "work-1",
			}),
		)
		expect(pumpRunMock).toHaveBeenCalledWith(
			"work-1",
			playbook,
			expect.objectContaining({ defaultModel: "test-model" }),
			expect.objectContaining({ abort: expect.any(AbortController) as unknown as AbortController }),
			expect.objectContaining({ runId: "work-1" }),
			expect.any(Function),
			expect.objectContaining({
				reasoningEffort: "medium",
				initialOutputs: { symbol: "AIR.EU" },
				durablePlaybookRunId: "work-1",
				ignoreAgentIdle: true,
			}),
		)
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("work-1", "done", null)
	})

	it("marks queued work as failed when the durable run fails", async () => {
		const item = workItem({ id: "work-2" })
		getPlaybookMock.mockReturnValue(playbook)
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.createPlaybookRun.mockReturnValue({ id: "work-2" })
		appHandle.getPlaybookRun.mockReturnValueOnce(null).mockReturnValue({ id: "work-2", error: "Step failed" })
		pumpRunMock.mockResolvedValue("error")
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("work-2", "error", "Step failed")
	})

	it("marks queued work as cancelled without failure backoff when the pump is aborted", async () => {
		const item = workItem({ id: "work-cancelled", scheduleId: "playbook:daily-research:queue" })
		getPlaybookMock.mockReturnValue({
			...playbook,
			schedulePolicy: { staleAfterSeconds: 3600, runWhen: "idle" },
		})
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.createPlaybookRun.mockReturnValue({ id: "work-cancelled" })
		appHandle.getPlaybookRun
			.mockReturnValueOnce(null)
			.mockReturnValue({ id: "work-cancelled", error: "Scheduled run cancelled" })
		pumpRunMock.mockResolvedValue("cancelled")
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("work-cancelled", "cancelled", "Scheduled run cancelled")
	})

	it("runs manually queued work items as manual durable playbook runs", async () => {
		const item = workItem({
			id: "manual-run",
			scheduleId: "playbook:daily-research:manual",
			title: "Daily Research",
			reasoningEffort: "xhigh",
		})
		getPlaybookMock.mockReturnValue(playbook)
		loadSettingsMock.mockResolvedValue({ defaultModel: "test-model", postRunHook: { playbookId: "soul-update" } })
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getPlaybookRun.mockReturnValueOnce(null).mockReturnValue({ id: "manual-run", error: null })
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(appHandle.createPlaybookRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "manual-run",
				playbookId: "daily-research",
				mode: "manual",
				triggeringUserId: "user-1",
				runAsUserId: "user-1",
				title: "Daily Research",
				workItemId: "manual-run",
			}),
		)
		expect(pumpRunMock).toHaveBeenCalledWith(
			"manual-run",
			playbook,
			expect.objectContaining({ defaultModel: "test-model" }),
			expect.any(Object),
			expect.any(Object),
			expect.any(Function),
			expect.objectContaining({ reasoningEffort: "xhigh", ignoreAgentIdle: true }),
		)
		expect(fireHookMock).not.toHaveBeenCalled()
	})

	it("queues the post-run hook after queued work finishes", async () => {
		const item = workItem({ id: "queued-run", scheduleId: "playbook:daily-research:queue" })
		getPlaybookMock.mockReturnValue({ ...playbook, schedule: "0 * * * *" })
		loadSettingsMock.mockResolvedValue({ defaultModel: "test-model", postRunHook: { playbookId: "soul-update" } })
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getPlaybookRun.mockReturnValueOnce(null).mockReturnValue({ id: "queued-run", error: null })
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(fireHookMock).toHaveBeenCalledWith("soul-update", "queued-run")
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith("queued-run", "done", null)
	})

	it("rejects an interrupted LLM-based capture before replaying it under deterministic capture", async () => {
		const dir = mkdtempSync(join(tmpdir(), "clara-memory-language-resume-"))
		try {
			writeFileSync(join(dir, "playbook.json"), JSON.stringify({ name: "Contract test", enabled: true }))
			writeFileSync(join(dir, "playbook.js"), "await result({ saved: true })")
			const scriptPath = join(dir, "playbook.js")
			const current = readFileSync(scriptPath, "utf8")
			// A run started with the retired generation step must not replay calls
			// with incompatible metadata or reinterpret its saved retelling.
			writeFileSync(scriptPath, '/* global prompt */\nawait prompt("prepare-memory.md", { useTools: false })\n')
			writeFileSync(join(dir, "prepare-memory.md"), "Generate an optional organized retelling.")
			const definition = folderToPlaybookDefinition(dir, "contract-test")
			const oldHash = playbookContentHash(definition)
			writeFileSync(scriptPath, current)
			rmSync(join(dir, "prepare-memory.md"))
			const item = workItem({ id: "old-language-capture", playbookId: definition.id })
			getPlaybookMock.mockReturnValue(definition)
			appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
			appHandle.markWorkItemRunning.mockReturnValue(item)
			appHandle.getPlaybookRun.mockReturnValue({ id: item.id, playbookHash: oldHash, startedAt: 1234 })
			appHandle.listPlaybookRunSteps.mockReturnValue([{ stepId: "orchestrator", status: "interrupted" }])
			const { ensurePlaybookQueueStarted } = await loadQueueWorker()
			await ensurePlaybookQueueStarted()
			await settleQueueWorker()
			expect(pumpRunMock).not.toHaveBeenCalled()
			expect(appHandle.finishWorkItem).toHaveBeenCalledWith(
				item.id,
				"error",
				"Playbook definition changed since this run started; cannot resume automatically",
			)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	})
	it("rejects a changed tool path before replaying completed work", async () => {
		const item = workItem({ id: "resume-path-change" })
		const original: PlaybookDefinition = {
			...playbook,
			steps: [
				{ id: "read", type: "tool", config: { tool: "read_file", args: { path: "/srv/tasks/input.json" } } },
			],
		}
		getPlaybookMock.mockReturnValue({
			...original,
			steps: [
				{
					id: "read",
					type: "tool",
					config: { tool: "read_file", args: { path: "/srv/playbooks/input.json" } },
				},
			],
		})
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getPlaybookRun.mockReturnValue({
			id: item.id,
			playbookHash: playbookContentHash(original),
			startedAt: 1234,
			error: null,
		})
		appHandle.listPlaybookRunSteps.mockReturnValue([{ stepId: "read", status: "succeeded" }])
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(pumpRunMock).not.toHaveBeenCalled()
		expect(appHandle.updatePlaybookRun).toHaveBeenCalledWith(item.id, expect.objectContaining({ status: "failed" }))
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith(
			item.id,
			"error",
			"Playbook definition changed since this run started; cannot resume automatically",
		)
	})

	it("fails a resumed queued run when the playbook definition changed after it started", async () => {
		const item = workItem({ id: "resume-work" })
		getPlaybookMock.mockReturnValue({
			...playbook,
			steps: [{ id: "new-step", type: "shell", config: { command: "echo changed" } }],
		})
		appHandle.claimNextWorkItem.mockReturnValueOnce(item).mockReturnValue(null)
		appHandle.markWorkItemRunning.mockReturnValue(item)
		appHandle.getPlaybookRun.mockReturnValue({
			id: "resume-work",
			playbookHash: "sha256:previous",
			startedAt: 1234,
			error: null,
		})
		appHandle.listPlaybookRunSteps.mockReturnValue([{ stepId: "old-step", status: "succeeded" }])
		const { ensurePlaybookQueueStarted } = await loadQueueWorker()

		await ensurePlaybookQueueStarted()
		await settleQueueWorker()

		expect(pumpRunMock).not.toHaveBeenCalled()
		expect(appHandle.updatePlaybookRun).toHaveBeenCalledWith(
			"resume-work",
			expect.objectContaining({
				status: "failed",
				currentStepId: null,
				error: "Playbook definition changed since this run started; cannot resume automatically",
			}),
		)
		expect(appHandle.finishWorkItem).toHaveBeenCalledWith(
			"resume-work",
			"error",
			"Playbook definition changed since this run started; cannot resume automatically",
		)
	})
})
