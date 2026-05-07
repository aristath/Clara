import { afterEach, describe, expect, it, vi } from "vitest"
import type { PipelineDefinition } from "$lib/types/task-pipeline"
import type { Settings } from "./settings"
import { pumpRun } from "./run-pump"

const executePipelineMock = vi.hoisted(() => vi.fn())
const pipelineToExecutionTargetMock = vi.hoisted(() => vi.fn())
const appMock = vi.hoisted(() => ({
	getTaskRun: vi.fn(),
	updateTaskRun: vi.fn(),
	appendTaskRunEvent: vi.fn(),
	upsertTaskRunStep: vi.fn(),
}))

vi.mock("./pipeline-executor", () => ({
	executePipeline: executePipelineMock,
	pipelineToExecutionTarget: pipelineToExecutionTargetMock,
}))

vi.mock("./run-history", () => ({
	appendRunEvent: vi.fn(),
	finishRunRecord: vi.fn(),
}))

vi.mock("./pipeline-activity", () => ({
	emitPipelineActivity: vi.fn(),
	emitPipelineExecutionActivity: vi.fn(),
}))

vi.mock("./app-db", () => ({
	getAppHandle: () => appMock,
}))

const pipeline: PipelineDefinition = {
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
		flush: vi.fn(async () => {}),
		finish: vi.fn(async () => {}),
	}
}

afterEach(() => {
	executePipelineMock.mockReset()
	pipelineToExecutionTargetMock.mockReset()
	pipelineToExecutionTargetMock.mockReturnValue({ id: pipeline.id, name: pipeline.name, steps: [] })
	appMock.getTaskRun.mockReset()
	appMock.updateTaskRun.mockReset()
	appMock.appendTaskRunEvent.mockReset()
	appMock.upsertTaskRunStep.mockReset()
})

describe("pumpRun durable task run persistence", () => {
	it("updates app-level task run lifecycle and events when a task run exists", async () => {
		appMock.getTaskRun.mockReturnValue({ id: "history-1" })
		executePipelineMock.mockImplementation(async function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
			yield { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }
		})

		const status = await pumpRun(
			"pipeline:daily-research",
			pipeline,
			[],
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{
				runMode: "balanced",
				historyId: "history-1",
				durableTaskRunId: "history-1",
			},
		)

		expect(status).toBe("done")
		expect(appMock.updateTaskRun).toHaveBeenCalledWith("history-1", expect.objectContaining({
			status: "running",
			startedAt: expect.any(Number),
		}))
		expect(appMock.updateTaskRun).toHaveBeenCalledWith("history-1", expect.objectContaining({
			status: "succeeded",
			currentStepId: null,
			completedAt: expect.any(Number),
			error: null,
		}))
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith("history-1", "run_start", expect.objectContaining({
			pipelineId: "daily-research",
		}), null)
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith("history-1", "node:start", expect.objectContaining({
			id: "fetch",
		}), "fetch")
		expect(appMock.appendTaskRunEvent).toHaveBeenCalledWith("history-1", "run_end", expect.objectContaining({
			status: "done",
		}), null)
	})

	it("persists durable step lifecycle state from execution events", async () => {
		const pipelineWithStep: PipelineDefinition = {
			...pipeline,
			steps: [{ id: "fetch", type: "shell", label: "Fetch", config: { command: "echo ok" }, timeout: 60 }],
		}
		appMock.getTaskRun.mockReturnValue({ id: "run-1" })
		pipelineToExecutionTargetMock.mockReturnValue({
			id: "daily-research",
			name: "Daily Research",
			steps: [{ id: "fetch", type: "shell", label: "Fetch", timeout: 60, config: { command: "echo ok" } }],
		})
		executePipelineMock.mockImplementation(async function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
			yield { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }
		})

		await pumpRun(
			"pipeline:daily-research",
			pipelineWithStep,
			[],
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{ durableTaskRunId: "run-1" },
		)

		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(expect.objectContaining({
			runId: "run-1",
			stepId: "fetch",
			stepType: "shell",
			status: "running",
			timeoutSeconds: 60,
			requiresLlm: false,
			startedAt: expect.any(Number),
			completedAt: null,
			error: null,
		}))
		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(expect.objectContaining({
			runId: "run-1",
			stepId: "fetch",
			stepType: "shell",
			status: "succeeded",
			timeoutSeconds: 60,
			requiresLlm: false,
			completedAt: expect.any(Number),
			error: null,
		}))
	})

	it("records LLM idle waits and step failures in durable step state", async () => {
		appMock.getTaskRun.mockReturnValue({ id: "run-1" })
		pipelineToExecutionTargetMock.mockReturnValue({
			id: "daily-research",
			name: "Daily Research",
			steps: [{ id: "read", type: "prompt", label: "Read", config: { prompt: "Read" } }],
		})
		executePipelineMock.mockImplementation(async function* () {
			yield { type: "node:start", id: "read", label: "Read" }
			yield { type: "node:waiting", id: "read", label: "Read", reason: "agent_idle" }
			yield { type: "node:error", id: "read", label: "Read", error: "timed out" }
		})

		const status = await pumpRun(
			"pipeline:daily-research",
			pipeline,
			[],
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{ durableTaskRunId: "run-1" },
		)

		expect(status).toBe("error")
		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(expect.objectContaining({
			runId: "run-1",
			stepId: "read",
			stepType: "prompt",
			status: "waiting",
			requiresLlm: true,
			waitedForIdle: true,
		}))
		expect(appMock.upsertTaskRunStep).toHaveBeenCalledWith(expect.objectContaining({
			runId: "run-1",
			stepId: "read",
			stepType: "prompt",
			status: "failed",
			requiresLlm: true,
			error: "timed out",
			completedAt: expect.any(Number),
		}))
		expect(appMock.updateTaskRun).toHaveBeenCalledWith("run-1", expect.objectContaining({
			status: "failed",
			error: 'Step "Read" failed: timed out',
		}))
	})

	it("does not require durable task run state for legacy callers", async () => {
		appMock.getTaskRun.mockReturnValue(null)
		executePipelineMock.mockImplementation(async function* () {
			yield { type: "node:start", id: "fetch", label: "Fetch" }
		})

		await expect(pumpRun(
			"pipeline:daily-research",
			pipeline,
			[],
			settings,
			{ abort: new AbortController() },
			logger(),
			vi.fn(),
			{
				runMode: "balanced",
				historyId: "history-1",
			},
		)).resolves.toBe("done")

		expect(appMock.updateTaskRun).not.toHaveBeenCalled()
		expect(appMock.appendTaskRunEvent).not.toHaveBeenCalled()
	})
})
