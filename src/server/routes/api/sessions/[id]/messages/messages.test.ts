import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"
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

beforeAll(async () => {
	const mod = await import("$lib/server/core/user-db")
	stmts = mod.stmts
})

const { DELETE, GET, POST, PUT } = await import("./route")

const SESSION_ID = "sess-1"

beforeEach(() => {
	stmts.deleteMessages.run(SESSION_ID)
	stmts.deleteSession.run(SESSION_ID)
	stmts.insertSession.run(SESSION_ID, "Test", 1000, 1000, null)
})

function makeEvent(body?: unknown) {
	return {
		params: { id: SESSION_ID } as Record<string, string>,
		request: new Request("http://test/api/sessions/sess-1/messages", {
			method: body !== undefined ? "POST" : "GET",
			headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		}),
	} as unknown as Parameters<typeof POST>[0]
}

describe("messages route — bumps session.updated_at", () => {
	it("names a new chat from its first message instead of leaving a placeholder", async () => {
		stmts.updateSessionName.run("New chat", 1000, SESSION_ID)
		stmts.markSessionNamePending.run(SESSION_ID)

		await POST(makeEvent({ role: "user", content: "Compare solar panel quotes for the house" }))

		expect(stmts.getSession.get(SESSION_ID)).toMatchObject({
			name: "Compare solar panel quotes for the house",
			name_source: "fallback",
		})
	})

	it("POST /messages bumps updated_at on the session", async () => {
		await POST(makeEvent({ role: "user", content: "hi" }))
		const row = stmts.getSession.get(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBeGreaterThan(1000)
	})

	it("PUT /messages (compact) bumps updated_at on the session", async () => {
		await PUT(makeEvent({ messages: [{ role: "user", content: "a" }] }))
		const row = stmts.getSession.get(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBeGreaterThan(1000)
	})

	it("DELETE /messages deletes all messages and bumps updated_at on the session", async () => {
		await POST(makeEvent({ role: "user", content: "hi" }))
		await DELETE(makeEvent())

		expect(stmts.loadMessages.all(SESSION_ID)).toEqual([])
		const row = stmts.getSession.get(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBeGreaterThan(1000)
	})

	it("GET /messages does not modify updated_at", async () => {
		await GET(makeEvent())
		const row = stmts.getSession.get(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBe(1000)
	})
})

describe("messages route — validates replacement payloads", () => {
	it("rejects invalid roles during PUT replacement", async () => {
		try {
			await PUT(makeEvent({ messages: [{ role: "system", content: "nope" }] }))
			throw new Error("expected PUT to reject")
		} catch (err) {
			expect(errorStatus(err)).toBe(400)
		}
	})

	it("rejects missing content during PUT replacement", async () => {
		try {
			await PUT(makeEvent({ messages: [{ role: "user" }] }))
			throw new Error("expected PUT to reject")
		} catch (err) {
			expect(errorStatus(err)).toBe(400)
		}
	})
})
