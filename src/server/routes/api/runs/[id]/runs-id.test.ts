import { beforeEach, describe, expect, it, vi } from "vitest"

const appMock = vi.hoisted(() => ({
	getTaskRun: vi.fn(),
	listTaskRunSteps: vi.fn(),
	listTaskRunEvents: vi.fn(),
}))
const getChatRunRecordMock = vi.hoisted(() => vi.fn())
const listChatRunEventsMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/core/app-db", () => ({
	getAppHandle: () => appMock,
}))

vi.mock("$lib/server/observability/chat-run-history", () => ({
	getChatRunRecord: getChatRunRecordMock,
	listChatRunEvents: listChatRunEventsMock,
}))

beforeEach(() => {
	appMock.getTaskRun.mockReset()
	appMock.listTaskRunSteps.mockReset()
	appMock.listTaskRunEvents.mockReset()
	getChatRunRecordMock.mockReset()
	listChatRunEventsMock.mockReset()
})

describe("/api/runs/[id]", () => {
	it("returns app-level task run details before falling back to chat run history", async () => {
		appMock.getTaskRun.mockReturnValue({
			id: "task-run",
			taskId: "daily-research",
			title: "Daily research",
			status: "running",
			currentStepId: "fetch",
			inputs: { symbol: "EXAMPLE.US" },
			taskHash: "sha256:abc",
			error: null,
			createdAt: 1000,
			updatedAt: 2000,
		})
		appMock.listTaskRunSteps.mockReturnValue([{ stepId: "fetch", status: "running" }])
		appMock.listTaskRunEvents.mockReturnValue([
			{
				id: 1,
				runId: "task-run",
				stepId: "fetch",
				eventType: "node:start",
				payload: { id: "fetch" },
				createdAt: 1500,
			},
		])
		const route = await import("./route")

		const response = route.GET({
			params: { id: "task-run" },
			url: new URL("http://test/api/runs/task-run?limit=200"),
		} as unknown as Parameters<typeof route.GET>[0])

		await expect(response.json()).resolves.toMatchObject({
			run: {
				id: "task-run",
				kind: "task",
				refId: "daily-research",
				status: "running",
				summary: "Current step: fetch",
			},
			inputs: { symbol: "EXAMPLE.US" },
			taskHash: "sha256:abc",
			steps: [{ stepId: "fetch", status: "running" }],
			events: [{ id: 1, runId: "task-run", eventType: "node:start", payload: { id: "fetch" } }],
		})
		expect(getChatRunRecordMock).not.toHaveBeenCalled()
		expect(listChatRunEventsMock).not.toHaveBeenCalled()
	})

	it("falls back to chat run history when no task run exists", async () => {
		appMock.getTaskRun.mockReturnValue(null)
		getChatRunRecordMock.mockReturnValue({
			id: "chat-run",
			kind: "chat",
			title: "Chat",
			refId: "session-1",
			status: "done",
			summary: null,
			error: null,
			createdAt: 1000,
			updatedAt: 2000,
		})
		listChatRunEventsMock.mockReturnValue([
			{ id: 1, eventType: "chunk", payload: { text: "hello" }, createdAt: 1500 },
		])
		const route = await import("./route")

		const response = route.GET({
			params: { id: "chat-run" },
			url: new URL("http://test/api/runs/chat-run?limit=200"),
		} as unknown as Parameters<typeof route.GET>[0])

		await expect(response.json()).resolves.toMatchObject({
			run: { id: "chat-run", kind: "chat" },
			events: [{ eventType: "chunk", payload: { text: "hello" } }],
		})
	})

	it("rejects invalid limit parameters before loading run data", async () => {
		const route = await import("./route")

		expect(() =>
			route.GET({
				params: { id: "task-run" },
				url: new URL("http://test/api/runs/task-run?limit=nope"),
			} as unknown as Parameters<typeof route.GET>[0]),
		).toThrow(expect.objectContaining({ status: 400 }))
		expect(appMock.getTaskRun).not.toHaveBeenCalled()
	})
})
