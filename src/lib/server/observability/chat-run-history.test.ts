import { beforeEach, expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({
	index: [] as unknown[],
	sessions: new Map<string, { id: string; name: string; meta: string }>(),
	locked: new Set<string>(),
	session: vi.fn(),
}))
vi.mock("../chat/document.ts", () => ({ documentIndex: () => fixture.index }))
vi.mock("../chat/file-store.ts", () => ({
	chatsDirectory: () => "/fixture/chats",
	chatStore: () => ({ session: fixture.session }),
}))
vi.mock("../chat/privacy.ts", () => ({ sessionIsLocked: (row: { id: string }) => fixture.locked.has(row.id) }))
vi.mock("../chat/internal-sessions.ts", () => ({ isInternalSessionMetadata: (meta?: string) => meta === "internal" }))
vi.mock("../core/users.ts", () => ({ currentUserId: () => "user-1" }))
vi.mock("./activity.ts", () => ({ recentActivity: () => [] }))
import { listChatRunRecords } from "./chat-run-history"

function record(id: string, refId: string | null, sequenceId: number, updatedAt = sequenceId) {
	return {
		id,
		refId,
		sequenceId,
		updatedAt,
		kind: "chat",
		title: id,
		status: "done",
		summary: null,
		error: null,
		createdAt: 1,
	}
}
beforeEach(() => {
	fixture.index = []
	fixture.sessions.clear()
	fixture.locked.clear()
	fixture.session.mockReset().mockImplementation((id: string) => fixture.sessions.get(id) ?? null)
})
it("projects each conversation once when thousands of runs share it", () => {
	fixture.sessions.set("chat", { id: "chat", name: "Public", meta: "{}" })
	const runs = Object.fromEntries(
		Array.from({ length: 10000 }, (_, index) => [String(index), record(String(index), "chat", index)]),
	)
	fixture.index = [{ state: { runs } }]
	expect(listChatRunRecords(200).map((run) => run.id)).toEqual(
		Array.from({ length: 200 }, (_, index) => String(9999 - index)),
	)
	expect(fixture.session).toHaveBeenCalledTimes(1)
})
it("preserves visibility, ordering and slicing and rechecks locks on every request", () => {
	for (const [id, meta] of [
		["public", "{}"],
		["private", "{}"],
		["worker", "internal"],
	])
		fixture.sessions.set(id, { id, name: id, meta })
	fixture.locked.add("private")
	fixture.index = [
		{
			state: {
				runs: Object.fromEntries(
					[
						record("public-one", "public", 1, 50),
						record("private", "private", 2, 100),
						record("worker", "worker", 3, 100),
						record("missing", "missing", 4, 40),
						record("transient", null, 5, 50),
						record("public-two", "public", 6, 50),
					].map((run) => [run.id, run]),
				),
			},
		},
	]
	expect(listChatRunRecords(3).map((run) => run.id)).toEqual(["public-two", "transient", "public-one"])
	expect(listChatRunRecords(0)).toEqual([])
	fixture.locked.clear()
	fixture.locked.add("public")
	expect(listChatRunRecords(10).map((run) => run.id)).toEqual(["private", "transient", "missing"])
})
