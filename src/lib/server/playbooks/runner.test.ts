import { RuntimeShutdownError } from "../core/shutdown"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PlaybookDefinition } from "$lib/types/playbook"
import type { Settings } from "$lib/types/settings"
import { pumpRun } from "./runner"

const executePlaybookMock = vi.hoisted(() => vi.fn())
const playbookToExecutionTargetMock = vi.hoisted(() => vi.fn())
const appMock = vi.hoisted(() => ({
	getPlaybookRun: vi.fn(),
	withPlaybookTransaction: <T>(fn: () => T): T => fn(),
	prepareExecutionResume: vi.fn(),
	updatePlaybookRun: vi.fn(),
	appendPlaybookRunEvent: vi.fn(),
	recordExecutionEvent: vi.fn(
		(_runId: string, _event: unknown, _metadata: unknown, _effort: unknown, _interrupted: boolean): string | null =>
			null,
	),
	listPlaybookRunSteps: vi.fn(),
	listPlaybookRunEvents: vi.fn(),
}))

vi.mock("./executor", () => ({
	executePlaybook: executePlaybookMock,
	playbookToExecutionTarget: playbookToExecutionTargetMock,
}))

vi.mock("./activity", () => ({
	emitPlaybookActivity: vi.fn(),
	emitPlaybookExecutionActivity: vi.fn(),
}))

vi.mock("../core/app-store", () => ({
	getAppHandle: () => appMock,
}))

const playbook: PlaybookDefinition = {
	id: "daily-research",
	name: "Daily Research",
	enabled: true,
	schedule: null,
	steps: [],
}

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "test-model",
	mcpServers: [],
	contextSize: 0,
	workspace: "/tmp",
}

beforeEach(() => {
	executePlaybookMock.mockReset()
	playbookToExecutionTargetMock.mockReset()
	playbookToExecutionTargetMock.mockReturnValue({ id: playbook.id, name: playbook.name, steps: [] })
	appMock.getPlaybookRun.mockReset()
	appMock.updatePlaybookRun.mockReset()
	appMock.appendPlaybookRunEvent.mockReset()
	appMock.recordExecutionEvent.mockReset()
	appMock.recordExecutionEvent.mockImplementation((_run, event) =>
		(event as { type: string }).type === "node:error" ? "native step failure" : null,
	)
	appMock.listPlaybookRunSteps.mockReset()
	appMock.listPlaybookRunSteps.mockReturnValue([])
	appMock.listPlaybookRunEvents.mockReset()
	appMock.listPlaybookRunEvents.mockReturnValue([])
	appMock.prepareExecutionResume.mockReset()
	appMock.prepareExecutionResume.mockReturnValue(null)
})

describe("pumpRun durable playbook run persistence", () => {
	it("retains recoverable run state and interrupted steps on service shutdown", async () => {
		const abort = new AbortController()
		appMock.getPlaybookRun.mockReturnValue({ id: "shutdown-run" })
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:start", id: "save", label: "Save" }
			abort.abort(new RuntimeShutdownError())
			yield { type: "node:error", id: "save", label: "Save", error: "Service shutdown" }
		})
		await pumpRun("shutdown-run", playbook, settings, { abort }, vi.fn(), {
			durablePlaybookRunId: "shutdown-run",
			initialOutputs: { sources: [{ session_id: "chat", message_id: 7 }] },
		})
		expect(
			appMock.updatePlaybookRun.mock.calls.some(([, patch]) =>
				["failed", "cancelled", "succeeded"].includes((patch as { status?: string }).status ?? ""),
			),
		).toBe(false)
		expect(appMock.recordExecutionEvent).toHaveBeenCalledWith(
			"shutdown-run",
			expect.objectContaining({ type: "node:error" }),
			expect.anything(),
			expect.anything(),
			true,
		)
		expect(executePlaybookMock.mock.calls[0][3]).toEqual({ sources: '[{"session_id":"chat","message_id":7}]' })
	})

	it("updates app-level playbook run lifecycle and events when a playbook run exists", async () => {
		appMock.getPlaybookRun.mockReturnValue({ id: "history-1" })
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
			yield { type: "node:token", id: "fetch", text: "live scratch" }
			yield { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }
		})

		const status = await pumpRun(
			"playbook:daily-research",
			playbook,
			settings,
			{ abort: new AbortController() },
			vi.fn(),
			{
				reasoningEffort: "medium",
				durablePlaybookRunId: "history-1",
			},
		)

		expect(status).toBe("done")
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"history-1",
			expect.objectContaining({
				status: "running",
				startedAt: expect.any(Number) as unknown as number,
			}),
		)
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"history-1",
			expect.objectContaining({
				status: "succeeded",
				currentStepId: null,
				completedAt: expect.any(Number) as unknown as number,
				error: null,
			}),
		)
		expect(appMock.appendPlaybookRunEvent).toHaveBeenCalledWith(
			"history-1",
			"run_start",
			expect.objectContaining({
				playbookId: "daily-research",
			}),
			null,
		)

		expect(appMock.recordExecutionEvent).toHaveBeenCalledWith(
			"history-1",
			expect.objectContaining({ type: "node:start", id: "fetch" }),
			expect.anything(),
			"medium",
			false,
		)
		expect(
			appMock.recordExecutionEvent.mock.calls.some(
				([, event]) => (event as { type: string }).type === "node:token",
			),
		).toBe(false)
		expect(appMock.appendPlaybookRunEvent).toHaveBeenCalledWith(
			"history-1",
			"run_end",
			expect.objectContaining({
				status: "done",
			}),
			null,
		)
	})

	it("passes completed durable step outputs back into resumed execution", async () => {
		appMock.getPlaybookRun.mockReturnValue({ id: "run-resume", startedAt: 1000 })
		appMock.prepareExecutionResume.mockReturnValue({
			outputs: { fetch: "cached article list" },
			interrupted: ["read"],
		})
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:start", id: "read", label: "Read" }
			yield { type: "node:complete", id: "read", label: "Read", output: "new read" }
		})

		await pumpRun("playbook:daily-research", playbook, settings, { abort: new AbortController() }, vi.fn(), {
			durablePlaybookRunId: "run-resume",
		})

		expect(executePlaybookMock).toHaveBeenCalledWith(
			playbook,
			settings,
			expect.any(AbortSignal),
			undefined,
			"xhigh",
			{ completedOutputs: new Map([["fetch", "cached article list"]]), interruptedSteps: new Set(["read"]) },
			{ agentWorkOwned: false, ignoreAgentIdle: false, runId: "run-resume" },
		)
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"run-resume",
			expect.objectContaining({
				status: "running",
				startedAt: 1000,
				completedAt: null,
			}),
		)
		expect(appMock.appendPlaybookRunEvent).toHaveBeenCalledWith(
			"run-resume",
			"run_start",
			expect.objectContaining({
				resumed: true,
				resumeStepCount: 1,
			}),
			null,
		)
	})

	it("fails safely instead of rerunning a completed step when its durable output is missing", async () => {
		appMock.getPlaybookRun.mockReturnValue({ id: "run-resume", startedAt: 1000 })
		appMock.prepareExecutionResume.mockImplementation(() => {
			throw new Error('Cannot resume playbook run run-resume: completed step "fetch" has no durable output event')
		})

		const write = vi.fn()
		const status = await pumpRun(
			"playbook:daily-research",
			playbook,
			settings,
			{ abort: new AbortController() },
			write,
			{ durablePlaybookRunId: "run-resume" },
		)

		expect(status).toBe("error")
		expect(executePlaybookMock).not.toHaveBeenCalled()
		expect(write.mock.calls[0]?.[0]).toContain("completed step")
		expect(write.mock.calls[0]?.[0]).toContain("has no durable output event")
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"run-resume",
			expect.objectContaining({
				status: "failed",
				error: 'Cannot resume playbook run run-resume: completed step "fetch" has no durable output event',
			}),
		)
	})

	it("records LLM idle waits and step failures in durable step state", async () => {
		appMock.getPlaybookRun.mockReturnValue({ id: "run-1" })
		playbookToExecutionTargetMock.mockReturnValue({
			id: "daily-research",
			name: "Daily Research",
			steps: [{ id: "read", type: "prompt", label: "Read", config: { prompt: "Read" } }],
		})
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:start", id: "read", label: "Read" }
			yield { type: "node:waiting", id: "read", label: "Read", reason: "agent_idle" }
			yield { type: "node:error", id: "read", label: "Read", error: "timed out" }
		})

		const status = await pumpRun(
			"playbook:daily-research",
			playbook,
			settings,
			{ abort: new AbortController() },
			vi.fn(),
			{ durablePlaybookRunId: "run-1" },
		)

		expect(status).toBe("error")

		expect(appMock.recordExecutionEvent).toHaveBeenCalledWith(
			"run-1",
			expect.objectContaining({ type: "node:waiting", id: "read" }),
			expect.objectContaining({
				read: expect.objectContaining({ stepType: "prompt", requiresLlm: true }) as unknown,
			}),
			expect.anything(),
			false,
		)
		expect(appMock.recordExecutionEvent).toHaveBeenCalledWith(
			"run-1",
			expect.objectContaining({ type: "node:error", error: "timed out" }),
			expect.anything(),
			expect.anything(),
			false,
		)
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"run-1",
			expect.objectContaining({
				status: "failed",
				error: "native step failure",
			}),
		)
	})

	it("fails safely when the durable playbook run record is missing", async () => {
		appMock.getPlaybookRun.mockReturnValue(null)
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
		})

		const write = vi.fn()
		await expect(
			pumpRun("playbook:daily-research", playbook, settings, { abort: new AbortController() }, write, {
				reasoningEffort: "medium",
				durablePlaybookRunId: "missing-run",
			}),
		).resolves.toBe("error")

		expect(write).toHaveBeenCalledWith(expect.stringContaining("durable playbook run record does not exist"))
		expect(executePlaybookMock).not.toHaveBeenCalled()
		expect(appMock.updatePlaybookRun).not.toHaveBeenCalled()
		expect(appMock.appendPlaybookRunEvent).not.toHaveBeenCalled()
	})

	it("records non-Error playbook execution failures with a useful message", async () => {
		appMock.getPlaybookRun.mockReturnValue({ id: "run-1" })
		executePlaybookMock.mockImplementation(function* () {
			// eslint-disable-next-line @typescript-eslint/only-throw-error -- deliberately throws a non-Error string to exercise the runner's non-Error failure handling
			throw "executor crashed"
			yield { type: "node:start", id: "never", label: "Never" }
		})

		const write = vi.fn()
		const status = await pumpRun(
			"playbook:daily-research",
			playbook,
			settings,
			{ abort: new AbortController() },
			write,
			{ durablePlaybookRunId: "run-1" },
		)

		expect(status).toBe("error")
		expect(write).toHaveBeenCalledWith(expect.stringContaining('"error":"executor crashed"'))
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"run-1",
			expect.objectContaining({
				status: "failed",
				error: "executor crashed",
			}),
		)
		expect(appMock.appendPlaybookRunEvent).toHaveBeenCalledWith(
			"run-1",
			"run_error",
			expect.objectContaining({
				error: "executor crashed",
			}),
			null,
		)
	})
})

it("recovers a nested inner permission scope from durable run metadata instead of granting playbook privileges", async () => {
	appMock.getPlaybookRun.mockReturnValue({ id: "private-child" })
	appMock.listPlaybookRunEvents.mockReturnValue([
		{ eventType: "permission_scope", payload: { profile: "inner_thought", sessionId: "inner_private" } },
	])
	executePlaybookMock.mockImplementation(function* () {
		yield { type: "done" }
	})
	await pumpRun("private-child", playbook, settings, { abort: new AbortController() }, vi.fn(), {
		durablePlaybookRunId: "private-child",
	})
	expect(executePlaybookMock.mock.calls[0][6]).toMatchObject({
		toolPermissionScope: { profile: "inner_thought", sessionId: "inner_private" },
	})
})
