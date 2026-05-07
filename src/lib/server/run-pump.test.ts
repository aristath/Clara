import { afterEach, describe, expect, it, vi } from "vitest"
import type { PipelineDefinition } from "$lib/types/task-pipeline"
import type { Settings } from "./settings"
import { pumpRun } from "./run-pump"

const executePipelineMock = vi.hoisted(() => vi.fn())
const appMock = vi.hoisted(() => ({
	getTaskRun: vi.fn(),
	updateTaskRun: vi.fn(),
	appendTaskRunEvent: vi.fn(),
}))

vi.mock("./pipeline-executor", () => ({
	executePipeline: executePipelineMock,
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
	appMock.getTaskRun.mockReset()
	appMock.updateTaskRun.mockReset()
	appMock.appendTaskRunEvent.mockReset()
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
