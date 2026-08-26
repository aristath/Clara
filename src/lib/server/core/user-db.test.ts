import { describe, it, expect } from "vitest"
import { getSessionsHandle, createSessionsDb } from "./user-db"

describe("createSessionsDb", () => {
	it("creates schema and basic CRUD works", () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "first", now, now, null)
		const row = stmts.getSession.get("s1") as { name: string }
		expect(row.name).toBe("first")
	})

	it("bumpSession updates updated_at without touching name", () => {
		const { stmts } = createSessionsDb(":memory:")
		const t0 = 1000
		stmts.insertSession.run("s1", "first", t0, t0, null)
		stmts.bumpSession.run(2000, "s1")
		const row = stmts.getSession.get("s1") as { name: string; updated_at: number }
		expect(row.name).toBe("first")
		expect(row.updated_at).toBe(2000)
	})

	it("listSessions orders by updated_at DESC", () => {
		const { stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("a", "A", 1000, 1000, null)
		stmts.insertSession.run("b", "B", 1000, 2000, null)
		stmts.insertSession.run("c", "C", 1000, 1500, null)
		const rows = stmts.listSessions.all() as { id: string }[]
		expect(rows.map((r) => r.id)).toEqual(["b", "c", "a"])
	})

	it("uses append-only message ids as chronology even when timestamps go backwards", () => {
		const { stmts } = createSessionsDb(":memory:")
		stmts.insertSession.run("s1", "Chat", 1000, 1000, null)
		stmts.insertMessage.run("s1", "user", "first", 2000)
		stmts.insertMessage.run("s1", "assistant", "second", 1000)

		const messages = stmts.loadMessages.all("s1") as { content: string }[]
		const session = (stmts.listSessions.all() as { latest_message: string }[])[0]

		expect(messages.map((message) => message.content)).toEqual(["first", "second"])
		expect(session.latest_message).toBe("second")
	})

	it("creates durable chat run history tables", () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertRunRecord.run("r1", "Chat", "s1", "running", null, null, now, now)
		stmts.appendRunEvent.run("r1", "chunk", JSON.stringify({ text: "hi" }), now)
		stmts.updateRunRecord.run("done", "ok", null, now + 1, "r1")

		const runs = stmts.listRunRecords.all(10) as { id: string; status: string }[]
		const events = stmts.listRunEvents.all("r1", 10) as { event_type: string }[]
		expect(runs).toMatchObject([{ id: "r1", status: "done" }])
		expect(events).toMatchObject([{ event_type: "chunk" }])
	})

	it("caches profile handles by sanitized user id", () => {
		expect(getSessionsHandle("User-1")).toBe(getSessionsHandle("user-1"))
		expect(getSessionsHandle(" User-1 ")).toBe(getSessionsHandle("user-1"))
	})
})
