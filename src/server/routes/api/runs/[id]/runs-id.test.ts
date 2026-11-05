import { beforeEach, describe, expect, it, vi } from "vitest"

const appMock = vi.hoisted(() => ({
	getPlaybookRun: vi.fn(),
	listPlaybookRunSteps: vi.fn(),
	listPlaybookRunEvents: vi.fn(),
}))
const getChatRunRecordMock = vi.hoisted(() => vi.fn())
const listChatRunEventsMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/core/app-store", () => ({
	getAppHandle: () => appMock,
}))

vi.mock("$lib/server/observability/chat-run-history", () => ({
	getChatRunRecord: getChatRunRecordMock,
	listChatRunEvents: listChatRunEventsMock,
}))

vi.mock("$lib/server/core/users", () => ({ currentUserId: () => "user-1" }))

beforeEach(() => {
	appMock.getPlaybookRun.mockReset()
	appMock.listPlaybookRunSteps.mockReset()
	appMock.listPlaybookRunEvents.mockReset()
	getChatRunRecordMock.mockReset()
	listChatRunEventsMock.mockReset()
})

describe("/api/runs/[id]", () => {
	it("returns app-level playbook run details before falling back to chat run history", async () => {
		appMock.getPlaybookRun.mockReturnValue({
			id: "task-run",
			playbookId: "daily-research",
			runAsUserId: "clara",
			title: "Daily research",
			status: "running",
			currentStepId: "fetch",
			inputs: { symbol: "AIR.EU" },
			playbookHash: "sha256:abc",
			error: null,
			createdAt: 1000,
			updatedAt: 2000,
		})
		appMock.listPlaybookRunSteps.mockReturnValue([{ stepId: "fetch", status: "running" }])
		appMock.listPlaybookRunEvents.mockReturnValue([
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
				kind: "playbook",
				refId: "daily-research",
				status: "running",
				summary: "Current step: fetch",
			},
			inputs: { symbol: "AIR.EU" },
			playbookHash: "sha256:abc",
			steps: [{ stepId: "fetch", status: "running" }],
			events: [{ id: 1, runId: "task-run", eventType: "node:start", payload: { id: "fetch" } }],
		})
		expect(getChatRunRecordMock).not.toHaveBeenCalled()
		expect(listChatRunEventsMock).not.toHaveBeenCalled()
	})

	it("falls back to chat run history when no playbook run exists", async () => {
		appMock.getPlaybookRun.mockReturnValue(null)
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
		expect(appMock.getPlaybookRun).not.toHaveBeenCalled()
	})
})

it("does not expose another caller's inputs, steps or events through a guessed run ID", async () => {
	appMock.getPlaybookRun.mockReturnValue({
		id: "private",
		playbookId: "private",
		runAsUserId: "user-2",
		triggeringUserId: "user-2",
		inputs: { secret: "private" },
	})
	const { GET } = await import("./route")
	expect(() =>
		GET({ params: { id: "private" }, url: new URL("http://test/api/runs/private") } as unknown as Parameters<
			typeof GET
		>[0]),
	).toThrow(expect.objectContaining({ status: 404 }))
	expect(appMock.listPlaybookRunSteps).not.toHaveBeenCalled()
	expect(appMock.listPlaybookRunEvents).not.toHaveBeenCalled()
	expect(getChatRunRecordMock).not.toHaveBeenCalled()
})
