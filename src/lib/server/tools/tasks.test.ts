import { beforeEach, describe, expect, it, vi } from "vitest"

const startManualTaskRunMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ taskRunId: "run-123" })))
const listTasksMock = vi.hoisted(() =>
	vi.fn(() => [
		{
			id: "rate-security",
			name: "Rate Security",
			description: "Produce a security rating.",
			enabled: true,
			schedule: null,
			steps: [],
		},
		{
			id: "draft-note",
			name: "Draft Note",
			enabled: false,
			schedule: null,
			steps: [],
		},
	]),
)
const getTaskByNameMock = vi.hoisted(() =>
	vi.fn(
		(nameOrId: string) =>
			listTasksMock().find(
				(task) =>
					task.id.toLowerCase() === nameOrId.trim().toLowerCase() ||
					task.name.toLowerCase() === nameOrId.trim().toLowerCase(),
			) ?? null,
	),
)
const appMock = vi.hoisted(() => ({
	getTaskRun: vi.fn(),
	listTaskRunEvents: vi.fn(),
}))

vi.mock("../tasks/manual-runs", () => ({
	startManualTaskRun: startManualTaskRunMock,
}))

vi.mock("../tasks/definitions", () => ({
	getTaskByName: getTaskByNameMock,
	listTasks: listTasksMock,
}))

vi.mock("../core/users", () => ({
	currentUserId: () => "user-1",
}))

vi.mock("../core/app-db", () => ({
	getAppHandle: () => appMock,
}))

function taskTool(name: string) {
	return import("./tasks").then(({ taskTools }) => {
		const tool = taskTools.find((candidate) => candidate.name === name)
		if (!tool) throw new Error(`Missing task tool ${name}`)
		return tool
	})
}

describe("task tools", () => {
	beforeEach(() => {
		startManualTaskRunMock.mockClear()
		listTasksMock.mockClear()
		getTaskByNameMock.mockClear()
		appMock.getTaskRun.mockReset()
		appMock.listTaskRunEvents.mockReset()
	})

	it("lists configured tasks", async () => {
		const tool = await taskTool("list_tasks")
		const result = await tool.execute({})

		expect(result).toMatchObject({ ok: true })
		expect(typeof result === "string" ? result : result.text).toContain("rate-security")
		expect(typeof result === "string" ? result : result.text).toContain("draft-note")
	})

	it("lists tasks independently of legacy enabled metadata", async () => {
		const tool = await taskTool("list_tasks")
		const result = await tool.execute({ enabled_only: true })
		const text = typeof result === "string" ? result : result.text

		expect(text).toContain("rate-security")
		expect(text).toContain("draft-note")
		expect(text).not.toContain("disabled")
	})

	it("starts a durable manual task run by id or exact name", async () => {
		const tool = await taskTool("run_task")
		const result = await tool.execute({
			task_id: "Rate Security",
			inputs: { symbol: "EXAMPLE.US", refresh: true, limit: 3 },
			mode: "deep",
		})

		expect(getTaskByNameMock).toHaveBeenCalledWith("Rate Security")
		expect(startManualTaskRunMock).toHaveBeenCalledWith({
			taskId: "rate-security",
			triggeringUserId: "user-1",
			body: {
				inputs: { symbol: "EXAMPLE.US", refresh: "true", limit: "3" },
				mode: "deep",
			},
		})
		if (typeof result === "string") throw new Error("expected a structured tool result, got a string")
		expect(result.ok).toBe(true)
		expect(result.data).toMatchObject({
			runId: "run-123",
			taskId: "rate-security",
			status: "queued",
		})
	})

	it("reads a durable task run status and final output", async () => {
		appMock.getTaskRun.mockReturnValue({
			id: "run-123",
			taskId: "rate-security",
			title: "Rate Security",
			status: "succeeded",
			currentStepId: null,
			error: null,
		})
		appMock.listTaskRunEvents.mockReturnValue([
			{
				eventType: "node:complete",
				stepId: "rate-security",
				payload: {
					label: "Rate Security",
					output: '{"symbol":"EXAMPLE.US","rating":0.72,"rationale":"Solid."}',
				},
			},
		])

		const tool = await taskTool("read_task_run")
		const result = await tool.execute({ run_id: "run-123" })

		if (typeof result === "string") throw new Error("expected a structured tool result, got a string")
		expect(result.ok).toBe(true)
		expect(result.text).toContain('"rating":0.72')
		expect(result.data).toMatchObject({
			runId: "run-123",
			taskId: "rate-security",
			status: "succeeded",
			final: true,
			outputStepId: "rate-security",
		})
	})
})
