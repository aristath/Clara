import { beforeEach, describe, expect, it, vi } from "vitest"
import type { TaskDefinition } from "$lib/types/task"
import type { Settings } from "$lib/types/settings"
import { pumpRun } from "./runner"

const executeTaskMock = vi.hoisted(() => vi.fn())
const taskToExecutionTargetMock = vi.hoisted(() => vi.fn())
const appMock = vi.hoisted(() => ({
	getTaskRun: vi.fn(),
	updateTaskRun: vi.fn(),
	appendTaskRunEvent: vi.fn(),
	upsertTaskRunStep: vi.fn(),
	listTaskRunSteps: vi.fn(),
	listTaskRunEvents: vi.fn(),
}))

vi.mock("./executor", () => ({
	executeTask: executeTaskMock,
	taskToExecutionTarget: taskToExecutionTargetMock,
}))

vi.mock("./activity", () => ({
	emitTaskActivity: vi.fn(),
	emitTaskExecutionActivity: vi.fn(),
}))

vi.mock("../core/app-db", () => ({
	getAppHandle: () => appMock,
}))

const task: TaskDefinition = {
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

function logger() {
	return {
		runId: "log-run",
		runDir: "/tmp/run",
		log: vi.fn(),
		stepLogPath: vi.fn(),
		flush: vi.fn(() => Promise.resolve()),
		finish: vi.fn(() => Promise.resolve()),
	}
}

beforeEach(() => {
	executeTaskMock.mockReset()
	taskToExecutionTargetMock.mockReset()
	taskToExecutionTargetMock.mockReturnValue({ id: task.id, name: task.name, steps: [] })
	appMock.getTaskRun.mockReset()
	appMock.updateTaskRun.mockReset()
	appMock.appendTaskRunEvent.mockReset()
	appMock.upsertTaskRunStep.mockReset()
	appMock.listTaskRunSteps.mockReset()
	appMock.listTaskRunSteps.mockReturnValue([])
	appMock.listTaskRunEvents.mockReset()
	appMock.listTaskRunEvents.mockReturnValue([])
})

describe("pumpRun durable task run persistence", () => {
	it("updates app-level task run lifecycle and events when a task run exists", async () => {
		appMock.getTaskRun.mockReturnValue({ id: "history-1" })
		executeTaskMock.mockImplementation(function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
			yield { type: "node:token", id: "fetch", text: "live scratch" }
			yield { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }
		})

		const status = await pumpRun(
			"task:daily-research",
			task,
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{
				runMode: "balanced",
				durableTaskRunId: "history-1",
			},
		)

		expect(status).toBe("done")
		expect(appMock.updateTaskRun).toHaveBeenCalledWith(
			"history-1",
			expect.objectContaining({
				status: "running",
				startedAt: expect.any(Number) as unknown as number,
			}),
		)
		expect(appMock.updateTaskRun).toHaveBeenCalledWith(
			"history-1",
			expect.objectContaining({
				status: "succeeded",
				currentStepId: null,
				completedAt: expect.any(Number) as unknown as number,
				error: null,
			}),
		)
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith(
			"history-1",
			"run_start",
			expect.objectContaining({
				taskId: "daily-research",
			}),
			null,
		)
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith(
			"history-1",
			"node:start",
			expect.objectContaining({
				id: "fetch",
			}),
			"fetch",
		)
		expect(appMock.appendTaskRunEvent).not.toHaveBeenCalledWith(
			"history-1",
			"node:token",
			expect.anything(),
			"fetch",
		)
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith(
			"history-1",
			"run_end",
			expect.objectContaining({
				status: "done",
			}),
			null,
		)
	})

	it("persists durable step lifecycle state from execution events", async () => {
		const taskWithStep: TaskDefinition = {
			...task,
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
		appMock.getTaskRun.mockReturnValue({ id: "run-1" })
		taskToExecutionTargetMock.mockReturnValue({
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
		executeTaskMock.mockImplementation(function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
			yield { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }
		})

		await pumpRun(
			"task:daily-research",
			taskWithStep,
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{ durableTaskRunId: "run-1" },
		)

		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(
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
		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(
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
		const taskWithLoop: TaskDefinition = {
			...task,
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
		appMock.getTaskRun.mockReturnValue({ id: "run-loop" })
		taskToExecutionTargetMock.mockReturnValue({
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
		executeTaskMock.mockImplementation(function* () {
			yield { type: "node:start", id: "read", label: "Read", loopPath: "articles[0]" }
			yield { type: "node:complete", id: "read", label: "Read", output: "first", loopPath: "articles[0]" }
			yield { type: "node:start", id: "read", label: "Read", loopPath: "articles[1]" }
			yield { type: "node:complete", id: "read", label: "Read", output: "second", loopPath: "articles[1]" }
		})

		await pumpRun(
			"task:daily-research",
			taskWithLoop,
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{ durableTaskRunId: "run-loop" },
		)

		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-loop",
				stepId: "articles[0]/read",
				stepType: "shell",
				timeoutSeconds: 45,
			}),
		)
		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-loop",
				stepId: "articles[1]/read",
				stepType: "shell",
				timeoutSeconds: 45,
			}),
		)
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith(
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
		appMock.getTaskRun.mockReturnValue({ id: "run-resume", startedAt: 1000 })
		appMock.listTaskRunSteps.mockReturnValue([
			{ stepId: "fetch", status: "succeeded" },
			{ stepId: "read", status: "interrupted" },
		])
		appMock.listTaskRunEvents.mockReturnValue([
			{ eventType: "node:complete", stepId: "fetch", payload: { output: "cached article list" } },
			{ eventType: "node:complete", stepId: "read", payload: { output: "unfinished read" } },
		])
		executeTaskMock.mockImplementation(function* () {
			yield { type: "node:start", id: "read", label: "Read" }
			yield { type: "node:complete", id: "read", label: "Read", output: "new read" }
		})

		await pumpRun("task:daily-research", task, settings, { abort: new AbortController() }, logger(), vi.fn(), {
			durableTaskRunId: "run-resume",
		})

		expect(executeTaskMock).toHaveBeenCalledWith(
			task,
			settings,
			expect.any(AbortSignal),
			expect.any(Object),
			undefined,
			"balanced",
			{ completedOutputs: new Map([["fetch", "cached article list"]]) },
			{ agentWorkOwned: false, ignoreAgentIdle: false, runId: "run-resume" },
		)
		expect(appMock.updateTaskRun).toHaveBeenCalledWith(
			"run-resume",
			expect.objectContaining({
				status: "running",
				startedAt: 1000,
				completedAt: null,
			}),
		)
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith(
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
		appMock.getTaskRun.mockReturnValue({ id: "run-resume", startedAt: 1000 })
		appMock.listTaskRunSteps.mockReturnValue([{ stepId: "fetch", status: "succeeded" }])
		appMock.listTaskRunEvents.mockReturnValue([])

		const write = vi.fn()
		const status = await pumpRun(
			"task:daily-research",
			task,
			settings,
			{ abort: new AbortController() },
			logger(),
			write,
			{ durableTaskRunId: "run-resume" },
		)

		expect(status).toBe("error")
		expect(executeTaskMock).not.toHaveBeenCalled()
		expect(write.mock.calls[0]?.[0]).toContain("completed step")
		expect(write.mock.calls[0]?.[0]).toContain("has no durable output event")
		expect(appMock.updateTaskRun).toHaveBeenCalledWith(
			"run-resume",
			expect.objectContaining({
				status: "failed",
				error: 'Cannot resume task run run-resume: completed step "fetch" has no durable output event',
			}),
		)
	})

	it("fails safely instead of rerunning interrupted non-resumable steps", async () => {
		const taskWithStep: TaskDefinition = {
			...task,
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
		appMock.getTaskRun.mockReturnValue({ id: "run-resume", startedAt: 1000 })
		appMock.listTaskRunSteps.mockReturnValue([
			{ stepId: "store", status: "interrupted", resumePolicy: "non_resumable" },
		])
		taskToExecutionTargetMock.mockReturnValue({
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
			"task:daily-research",
			taskWithStep,
			settings,
			{ abort: new AbortController() },
			logger(),
			write,
			{ durableTaskRunId: "run-resume" },
		)

		expect(status).toBe("error")
		expect(executeTaskMock).not.toHaveBeenCalled()
		expect(write.mock.calls[0]?.[0]).toContain("non_resumable")
		expect(appMock.updateTaskRun).toHaveBeenCalledWith(
			"run-resume",
			expect.objectContaining({
				status: "failed",
				error: 'Cannot resume task run run-resume: interrupted step "store" is marked non_resumable',
			}),
		)
	})

	it("records LLM idle waits and step failures in durable step state", async () => {
		appMock.getTaskRun.mockReturnValue({ id: "run-1" })
		taskToExecutionTargetMock.mockReturnValue({
			id: "daily-research",
			name: "Daily Research",
			steps: [{ id: "read", type: "prompt", label: "Read", config: { prompt: "Read" } }],
		})
		executeTaskMock.mockImplementation(function* () {
			yield { type: "node:start", id: "read", label: "Read" }
			yield { type: "node:waiting", id: "read", label: "Read", reason: "agent_idle" }
			yield { type: "node:error", id: "read", label: "Read", error: "timed out" }
		})

		const status = await pumpRun(
			"task:daily-research",
			task,
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{ durableTaskRunId: "run-1" },
		)

		expect(status).toBe("error")
		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(
			expect.objectContaining({
				runId: "run-1",
				stepId: "read",
				stepType: "prompt",
				status: "waiting",
				requiresLlm: true,
				waitedForIdle: true,
			}),
		)
		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(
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
		expect(appMock.updateTaskRun).toHaveBeenCalledWith(
			"run-1",
			expect.objectContaining({
				status: "failed",
				error: 'Step "Read" failed: timed out',
			}),
		)
	})

	it("fails safely when the durable task run record is missing", async () => {
		appMock.getTaskRun.mockReturnValue(null)
		executeTaskMock.mockImplementation(function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
		})

		const write = vi.fn()
		await expect(
			pumpRun("task:daily-research", task, settings, { abort: new AbortController() }, logger(), write, {
				runMode: "balanced",
				durableTaskRunId: "missing-run",
			}),
		).resolves.toBe("error")

		expect(write).toHaveBeenCalledWith(expect.stringContaining("durable task run record does not exist"))
		expect(executeTaskMock).not.toHaveBeenCalled()
		expect(appMock.updateTaskRun).not.toHaveBeenCalled()
		expect(appMock.appendTaskRunEvent).not.toHaveBeenCalled()
	})

	it("records non-Error task execution failures with a useful message", async () => {
		appMock.getTaskRun.mockReturnValue({ id: "run-1" })
		executeTaskMock.mockImplementation(function* () {
			// eslint-disable-next-line @typescript-eslint/only-throw-error -- deliberately throws a non-Error string to exercise the runner's non-Error failure handling
			throw "executor crashed"
			yield { type: "node:start", id: "never", label: "Never" }
		})

		const write = vi.fn()
		const status = await pumpRun(
			"task:daily-research",
			task,
			settings,
			{ abort: new AbortController() },
			logger(),
			write,
			{ durableTaskRunId: "run-1" },
		)

		expect(status).toBe("error")
		expect(write).toHaveBeenCalledWith(expect.stringContaining('"error":"executor crashed"'))
		expect(appMock.updateTaskRun).toHaveBeenCalledWith(
			"run-1",
			expect.objectContaining({
				status: "failed",
				error: "executor crashed",
			}),
		)
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith(
			"run-1",
			"run_error",
			expect.objectContaining({
				error: "executor crashed",
			}),
			null,
		)
	})
})
