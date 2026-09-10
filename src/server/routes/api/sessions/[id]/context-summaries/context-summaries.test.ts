import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"
import { activateContextSummary } from "$lib/server/chat/context-store"
import { errorStatus } from "@clara/shared"

vi.mock("$lib/server/core/user-db", async () => {
	const real = await vi.importActual<typeof import("$lib/server/core/user-db")>("$lib/server/core/user-db")
	const handle = real.createSessionsDb(":memory:")
	return {
		createSessionsDb: real.createSessionsDb,
		db: handle.db,
		stmts: handle.stmts,
		getSessionsHandle: () => handle,
	}
})

let stmts: SessionStmts
const { GET } = await import("./route")

beforeAll(async () => {
	stmts = (await import("$lib/server/core/user-db")).stmts
})

beforeEach(() => {
	stmts.deleteMessages.run("s1")
	stmts.deleteSession.run("s1")
	stmts.insertSession.run("s1", "Test", 1, 1, null)
})

describe("session context summaries route", () => {
	it("returns descriptors for summaries in the active snapshot", async () => {
		const first = Number(stmts.insertMessage.run("s1", "user", "first", 2).lastInsertRowid)
		const second = Number(stmts.insertMessage.run("s1", "assistant", "second", 3).lastInsertRowid)
		const committed = activateContextSummary({
			sessionId: "s1",
			expectedSnapshotId: null,
			content: "what matters",
			sourceMessageIds: [first, second],
			retainedMessageIds: [],
			mode: "semantic",
		})

		const response = await GET({ params: { id: "s1" } } as never)

		expect(response.status).toBe(200)
		await expect(response.json()).resolves.toEqual([
			expect.objectContaining({
				snapshotId: committed.snapshotId,
				summaryMessageId: committed.summaryMessageId,
				coveredThroughMessageId: second,
				sourceMessageCount: 2,
			}),
		])
	})

	it("rejects a missing session", async () => {
		try {
			await GET({ params: { id: "missing" } } as never)
			throw new Error("expected GET to reject")
		} catch (cause) {
			expect(errorStatus(cause)).toBe(404)
		}
	})

	it("does not expose summaries from a locked private session", async () => {
		const { db } = await import("$lib/server/core/user-db")
		db.prepare(`UPDATE sessions SET meta = ? WHERE id = ?`).run(
			JSON.stringify({ privacy: { private: true } }),
			"s1",
		)

		try {
			await GET({ params: { id: "s1" } } as never)
			throw new Error("expected GET to reject")
		} catch (cause) {
			expect(errorStatus(cause)).toBe(423)
		}
	})
})
