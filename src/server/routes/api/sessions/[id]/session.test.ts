import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"

vi.mock("$lib/server/core/user-db", async () => {
	const real = await vi.importActual<typeof import("$lib/server/core/user-db")>("$lib/server/core/user-db")
	const handle = real.createSessionsDb(":memory:")
	return {
		createSessionsDb: real.createSessionsDb,
		db: handle.db,
		stmts: handle.stmts,
	}
})

let stmts: SessionStmts

beforeAll(async () => {
	const mod = await import("$lib/server/core/user-db")
	stmts = mod.stmts
})

const { PUT } = await import("./route")
const { formatDefaultChatSessionName } = await import("$lib/server/chat/sessions")

const SESSION_ID = "sess-1"

beforeEach(() => {
	stmts.deleteSession.run(SESSION_ID)
	stmts.insertSession.run(SESSION_ID, "Test", 1000, 1000, null)
})

function makeEvent(body: unknown) {
	return {
		params: { id: SESSION_ID } as Record<string, string>,
		request: new Request("http://test/api/sessions/sess-1", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as unknown as Parameters<typeof PUT>[0]
}

describe("session route", () => {
	it("accepts string and null agent_id values", async () => {
		await PUT(makeEvent({ agent_id: "magi" }))
		expect((stmts.getSession.get(SESSION_ID) as { agent_id: string | null }).agent_id).toBe("magi")

		await PUT(makeEvent({ agent_id: null }))
		expect((stmts.getSession.get(SESSION_ID) as { agent_id: string | null }).agent_id).toBeNull()
	})

	it("rejects non-string agent_id values with a 400", async () => {
		await expect(PUT(makeEvent({ agent_id: 123 }))).rejects.toMatchObject({ status: 400 })
	})

	it("rejects non-string name values with a 400", async () => {
		await expect(PUT(makeEvent({ name: { bad: true } }))).rejects.toMatchObject({ status: 400 })
	})

	it("trims renamed sessions before saving", async () => {
		const response = await PUT(makeEvent({ name: "  Portfolio review  " }))
		const session = (await response.json()) as { name: string }

		expect(session.name).toBe("Portfolio review")
		expect((stmts.getSession.get(SESSION_ID) as { name: string }).name).toBe("Portfolio review")
	})

	it("resets blank session names to the first message timestamp", async () => {
		const firstMessageAt = new Date(2026, 4, 19, 8, 23).getTime()
		stmts.insertMessage.run(SESSION_ID, "user", "Hello", firstMessageAt)

		const response = await PUT(makeEvent({ name: "   " }))
		const session = (await response.json()) as { name: string }

		expect(session.name).toBe("260519-0823")
		expect((stmts.getSession.get(SESSION_ID) as { name: string }).name).toBe(
			formatDefaultChatSessionName(firstMessageAt),
		)
	})

	it("archives and unarchives a session", async () => {
		await PUT(makeEvent({ archived: true }))
		expect((stmts.getSession.get(SESSION_ID) as { archived_at: number | null }).archived_at).toBeGreaterThan(1000)

		await PUT(makeEvent({ archived: false }))
		expect((stmts.getSession.get(SESSION_ID) as { archived_at: number | null }).archived_at).toBeNull()
	})

	it("rejects non-boolean archive values with a 400", async () => {
		await expect(PUT(makeEvent({ archived: "yes" }))).rejects.toMatchObject({ status: 400 })
	})
})
