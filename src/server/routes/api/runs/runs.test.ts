import { beforeEach, describe, expect, it, vi } from "vitest"

const listPlaybookRunsMock = vi.hoisted(() => vi.fn())
const listChatRunRecordsMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/core/app-store", () => ({
	getAppHandle: () => ({ listPlaybookRuns: listPlaybookRunsMock }),
}))

vi.mock("$lib/server/observability/chat-run-history", () => ({
	listChatRunRecords: listChatRunRecordsMock,
}))

vi.mock("$lib/server/core/users", () => ({ currentUserId: () => "user-1" }))

beforeEach(() => {
	listPlaybookRunsMock.mockReset()
	listChatRunRecordsMock.mockReset()
})

describe("/api/runs", () => {
	it("lists app-level playbook runs plus chat runs", async () => {
		listPlaybookRunsMock.mockReturnValue([
			{
				id: "task-run",
				playbookId: "daily-research",
				runAsUserId: "clara",
				title: "Daily research",
				status: "succeeded",
				currentStepId: null,
				error: null,
				createdAt: 1000,
				updatedAt: 3000,
			},
		])
		listChatRunRecordsMock.mockReturnValue([
			{
				id: "chat-run",
				kind: "chat",
				title: "Chat",
				refId: "session-1",
				status: "done",
				summary: null,
				error: null,
				createdAt: 1000,
				updatedAt: 2000,
			},
		])
		const route = await import("./route")

		const response = route.GET({
			url: new URL("http://test/api/runs?limit=50"),
		} as unknown as Parameters<typeof route.GET>[0])

		await expect(response.json()).resolves.toMatchObject([
			{ id: "task-run", kind: "playbook", refId: "daily-research", status: "done" },
			{ id: "chat-run", kind: "chat", refId: "session-1", status: "done" },
		])
	})

	it("rejects invalid limit parameters", async () => {
		const route = await import("./route")

		expect(() =>
			route.GET({
				url: new URL("http://test/api/runs?limit=nope"),
			} as unknown as Parameters<typeof route.GET>[0]),
		).toThrow(expect.objectContaining({ status: 400 }))
		expect(listPlaybookRunsMock).not.toHaveBeenCalled()
	})
})

it("keeps caller-scoped runs private while retaining shared and initiated work", async () => {
	listPlaybookRunsMock.mockReturnValue([
		{
			id: "foreign",
			playbookId: "private",
			runAsUserId: "user-2",
			triggeringUserId: "user-2",
			status: "running",
			updatedAt: 4000,
		},
		{ id: "shared", playbookId: "public", runAsUserId: "clara", status: "succeeded", updatedAt: 3000 },
		{
			id: "initiated",
			playbookId: "delegated",
			runAsUserId: "user-2",
			triggeringUserId: "user-1",
			status: "succeeded",
			updatedAt: 2000,
		},
	])
	listChatRunRecordsMock.mockReturnValue([])
	const { GET } = await import("./route")
	const response = GET({ url: new URL("http://test/api/runs?limit=80") } as unknown as Parameters<typeof GET>[0])
	expect(((await response.json()) as { id: string }[]).map((run) => run.id)).toEqual(["shared", "initiated"])
})
