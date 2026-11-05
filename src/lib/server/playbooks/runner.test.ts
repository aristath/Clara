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
	getPlaybookStepOutput: vi.fn(),
	updatePlaybookRun: vi.fn(),
	appendPlaybookRunEvent: vi.fn(),
	upsertPlaybookRunStep: vi.fn(),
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
	appMock.upsertPlaybookRunStep.mockReset()
	appMock.listPlaybookRunSteps.mockReset()
	appMock.listPlaybookRunSteps.mockReturnValue([])
	appMock.listPlaybookRunEvents.mockReset()
	appMock.listPlaybookRunEvents.mockReturnValue([])
	appMock.getPlaybookStepOutput.mockImplementation((_runId: string, stepId: string) => {
		const events = appMock.listPlaybookRunEvents() as { stepId: string; payload: { output?: unknown } }[]
		const output = events.filter((event) => event.stepId === stepId).at(-1)?.payload.output
		return typeof output === "string" ? output : null
	})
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
		expect(appMock.upsertPlaybookRunStep).toHaveBeenCalledWith(expect.objectContaining({ status: "interrupted" }))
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
		expect(appMock.appendPlaybookRunEvent).toHaveBeenCalledWith(
			"history-1",
			"node:start",
			expect.objectContaining({
				id: "fetch",
			}),
			"fetch",
		)
		expect(appMock.appendPlaybookRunEvent).not.toHaveBeenCalledWith(
			"history-1",
			"node:token",
			expect.anything(),
			"fetch",
		)
		expect(appMock.appendPlaybookRunEvent).toHaveBeenCalledWith(
			"history-1",
			"run_end",
			expect.objectContaining({
				status: "done",
			}),
			null,
		)
	})

	it("persists durable step lifecycle state from execution events", async () => {
		const playbookWithStep: PlaybookDefinition = {
			...playbook,
			steps: [
				{
					id: "fetch",
					type: "shell",
					label: "Fetch",
					config: { command: "echo ok" },
					timeout: 60,
					resumePolicy: "idempotent",
					idempotencyKey: "fetch:daily",
				},
			],
		}
		appMock.getPlaybookRun.mockReturnValue({ id: "run-1" })
		playbookToExecutionTargetMock.mockReturnValue({
			id: "daily-research",
			name: "Daily Research",
			steps: [
				{
					id: "fetch",
					type: "shell",
					label: "Fetch",
					timeout: 60,
					resumePolicy: "idempotent",
					idempotencyKey: "fetch:daily",
					config: { command: "echo ok" },
				},
			],
		})
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
			yield { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }
		})

		await pumpRun(
			"playbook:daily-research",
			playbookWithStep,
			settings,
			{ abort: new AbortController() },
			vi.fn(),
			{ durablePlaybookRunId: "run-1" },
		)

		expect(appMock.upsertPlaybookRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-1",
				stepId: "fetch",
				stepType: "shell",
				status: "running",
				timeoutSeconds: 60,
				requiresLlm: false,
				resumePolicy: "idempotent",
				idempotencyKey: "fetch:daily",
				startedAt: expect.any(Number) as unknown as number,
				completedAt: null,
				error: null,
			}),
		)
		expect(appMock.upsertPlaybookRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-1",
				stepId: "fetch",
				stepType: "shell",
				status: "succeeded",
				timeoutSeconds: 60,
				requiresLlm: false,
				resumePolicy: "idempotent",
				idempotencyKey: "fetch:daily",
				completedAt: expect.any(Number) as unknown as number,
				error: null,
			}),
		)
	})

	it("persists loop iterations as separate durable step instances", async () => {
		const playbookWithLoop: PlaybookDefinition = {
			...playbook,
			steps: [
				{
					id: "articles",
					type: "loop",
					stepId: "select",
					parseAs: "json-array",
					body: [{ id: "read", type: "shell", label: "Read", config: { command: "echo ok" }, timeout: 45 }],
				},
			],
		}
		appMock.getPlaybookRun.mockReturnValue({ id: "run-loop" })
		playbookToExecutionTargetMock.mockReturnValue({
			id: "daily-research",
			name: "Daily Research",
			steps: [
				{
					id: "articles",
					type: "loop",
					label: "Articles",
					config: { stepId: "select", parseAs: "json-array" },
					body: [{ id: "read", type: "shell", label: "Read", timeout: 45, config: { command: "echo ok" } }],
				},
			],
		})
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:start", id: "read", label: "Read", loopPath: "articles[0]" }
			yield { type: "node:complete", id: "read", label: "Read", output: "first", loopPath: "articles[0]" }
			yield { type: "node:start", id: "read", label: "Read", loopPath: "articles[1]" }
			yield { type: "node:complete", id: "read", label: "Read", output: "second", loopPath: "articles[1]" }
		})

		await pumpRun(
			"playbook:daily-research",
			playbookWithLoop,
			settings,
			{ abort: new AbortController() },
			vi.fn(),
			{ durablePlaybookRunId: "run-loop" },
		)

		expect(appMock.upsertPlaybookRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-loop",
				stepId: "articles[0]/read",
				stepType: "shell",
				timeoutSeconds: 45,
			}),
		)
		expect(appMock.upsertPlaybookRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-loop",
				stepId: "articles[1]/read",
				stepType: "shell",
				timeoutSeconds: 45,
			}),
		)
		expect(appMock.appendPlaybookRunEvent).toHaveBeenCalledWith(
			"run-loop",
			"node:start",
			expect.objectContaining({
				id: "read",
				loopPath: "articles[0]",
			}),
			"articles[0]/read",
		)
	})

	it("passes completed durable step outputs back into resumed execution", async () => {
		appMock.getPlaybookRun.mockReturnValue({ id: "run-resume", startedAt: 1000 })
		appMock.listPlaybookRunSteps.mockReturnValue([
			{ stepId: "fetch", status: "succeeded" },
			{ stepId: "read", status: "interrupted" },
		])
		appMock.listPlaybookRunEvents.mockReturnValue([
			{ eventType: "node:complete", stepId: "fetch", payload: { output: "cached article list" } },
			{ eventType: "node:complete", stepId: "read", payload: { output: "unfinished read" } },
		])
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
		appMock.listPlaybookRunSteps.mockReturnValue([{ stepId: "fetch", status: "succeeded" }])
		appMock.listPlaybookRunEvents.mockReturnValue([])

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

	it("fails safely instead of rerunning interrupted non-resumable steps", async () => {
		const playbookWithStep: PlaybookDefinition = {
			...playbook,
			steps: [
				{
					id: "store",
					type: "shell",
					label: "Store",
					config: { command: "echo store" },
					resumePolicy: "non_resumable",
				},
			],
		}
		appMock.getPlaybookRun.mockReturnValue({ id: "run-resume", startedAt: 1000 })
		appMock.listPlaybookRunSteps.mockReturnValue([
			{ stepId: "store", status: "interrupted", resumePolicy: "non_resumable" },
		])
		playbookToExecutionTargetMock.mockReturnValue({
			id: "daily-research",
			name: "Daily Research",
			steps: [
				{
					id: "store",
					type: "shell",
					label: "Store",
					resumePolicy: "non_resumable",
					config: { command: "echo store" },
				},
			],
		})

		const write = vi.fn()
		const status = await pumpRun(
			"playbook:daily-research",
			playbookWithStep,
			settings,
			{ abort: new AbortController() },
			write,
			{ durablePlaybookRunId: "run-resume" },
		)

		expect(status).toBe("error")
		expect(executePlaybookMock).not.toHaveBeenCalled()
		expect(write.mock.calls[0]?.[0]).toContain("non_resumable")
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"run-resume",
			expect.objectContaining({
				status: "failed",
				error: 'Cannot resume playbook run run-resume: interrupted step "store" is marked non_resumable',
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
		expect(appMock.upsertPlaybookRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-1",
				stepId: "read",
				stepType: "prompt",
				status: "waiting",
				requiresLlm: true,
				waitedForIdle: true,
			}),
		)
		expect(appMock.upsertPlaybookRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-1",
				stepId: "read",
				stepType: "prompt",
				status: "failed",
				requiresLlm: true,
				error: "timed out",
				completedAt: expect.any(Number) as unknown as number,
			}),
		)
		expect(appMock.updatePlaybookRun).toHaveBeenCalledWith(
			"run-1",
			expect.objectContaining({
				status: "failed",
				error: 'Step "Read" failed: timed out',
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

it.each(["auto", "idempotent"] as const)(
	"handles interrupted shell policy %s without guessing about its effects",
	async (policy) => {
		const target = {
			id: playbook.id,
			name: playbook.name,
			steps: [
				{ id: "work", type: "shell", label: "Work", resumePolicy: policy, config: { command: "echo effect" } },
			],
		}
		playbookToExecutionTargetMock.mockReturnValue(target)
		appMock.getPlaybookRun.mockReturnValue({ id: "shell-resume", startedAt: 1000 })
		appMock.listPlaybookRunSteps.mockReturnValue([
			{ stepId: "work", stepType: "shell", status: "interrupted", resumePolicy: policy },
		])
		executePlaybookMock.mockImplementation(function* () {
			yield { type: "node:complete", id: "work", label: "Work", output: "effect" }
		})
		const write = vi.fn()
		const status = await pumpRun("shell-resume", playbook, settings, { abort: new AbortController() }, write, {
			durablePlaybookRunId: "shell-resume",
		})
		if (policy === "auto") {
			expect(status).toBe("error")
			expect(executePlaybookMock).not.toHaveBeenCalled()
			expect(write.mock.calls[0]?.[0]).toContain("inspect its outcome")
		} else {
			expect(status).toBe("done")
			expect(executePlaybookMock).toHaveBeenCalledTimes(1)
		}
	},
)
