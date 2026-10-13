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

it("returns the send receipt even after a queued turn finishes", async () => {
	const { db } = await import("$lib/server/core/user-db")
	const response = await POST(makeEvent({ role: "user", content: "receipt request" }))
	const message = (await response.json()) as { id: number }
	db.prepare(
		"INSERT INTO chat_message_queue(request_id,session_id,content,options,status,message_id,created_at) VALUES (?,?,?,'{}','done',?,1)",
	).run("completed-receipt", SESSION_ID, '"receipt request"', message.id)
	try {
		const result = await GET(makeEvent())
		const saved = (await result.json()) as { id: number; request_id?: string }[]
		expect(saved.find((row) => row.id === message.id)?.request_id).toBe("completed-receipt")
	} finally {
		db.prepare("DELETE FROM chat_message_queue WHERE request_id=?").run("completed-receipt")
	}
})

const SESSION_ID = "sess-1"

beforeEach(() => {
	stmts.deleteMessages.run(SESSION_ID)
	stmts.deleteSession.run(SESSION_ID)
	stmts.insertSession.run(SESSION_ID, "Test", 1000, 1000, null)
})

function makeEvent(body?: unknown, id = SESSION_ID) {
	return {
		params: { id } as Record<string, string>,
		request: new Request("http://test/api/sessions/sess-1/messages", {
			method: body !== undefined ? "POST" : "GET",
			headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		}),
	} as unknown as Parameters<typeof POST>[0]
}

function expectSyncStatus(run: () => unknown, status: number): void {
	try {
		run()
		throw new Error("expected route to reject")
	} catch (error) {
		expect(errorStatus(error)).toBe(status)
	}
}

describe("messages route — bumps session.updated_at", () => {
	it("rejects every normal transcript operation for the system notification session", async () => {
		stmts.insertSession.run("system_notifications", "system_notifications", 1, 1, null)
		const read = makeEvent(undefined, "system_notifications")
		const append = makeEvent({ role: "assistant", content: "forbidden" }, "system_notifications")
		const replace = makeEvent({ messages: [] }, "system_notifications")

		expectSyncStatus(() => GET(read), 404)
		await expect(POST(append)).rejects.toMatchObject({ status: 404 })
		await expect(PUT(replace)).rejects.toMatchObject({ status: 404 })
		expectSyncStatus(() => DELETE(read), 404)
		expect(stmts.loadMessages.all("system_notifications")).toEqual([])
		stmts.deleteSession.run("system_notifications")
	})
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

	it("GET exposes finalized and durable in-progress raw messages but not empty placeholders", async () => {
		const raw = stmts.insertMessage.run(SESSION_ID, "user", "visible", 1001)
		const { db } = await import("$lib/server/core/user-db")
		db.prepare(
			`INSERT INTO messages (session_id, role, content, kind, state, finalized_at, created_at)
			 VALUES (?, 'assistant', 'hidden summary', 'summary', 'final', 1002, 1002)`,
		).run(SESSION_ID)
		const unfinished = stmts.insertStreamingMessage.run(SESSION_ID, "assistant", "unfinished", 1003)
		stmts.insertStreamingMessage.run(SESSION_ID, "assistant", '{"version":1,"parts":[]}', 1004)

		const response = await GET(makeEvent())
		const messages = (await response.json()) as { id: number; content: unknown }[]

		expect(messages.map((message) => message.id)).toEqual([
			Number(raw.lastInsertRowid),
			Number(unfinished.lastInsertRowid),
		])
	})

	it.each(["PUT", "DELETE"] as const)(
		"%s resets active context history with the explicit transcript mutation",
		async (method) => {
			const source = Number(stmts.insertMessage.run(SESSION_ID, "user", "old", 1001).lastInsertRowid)
			const { activateContextSummary } = await import("$lib/server/chat/context-store")
			const { db } = await import("$lib/server/core/user-db")
			activateContextSummary(
				{
					sessionId: SESSION_ID,
					expectedSnapshotId: null,
					content: "summary",
					sourceMessageIds: [source],
					retainedMessageIds: [],
					mode: "semantic",
					hierarchyLevel: 0,
				},
				db,
			)

			if (method === "PUT") await PUT(makeEvent({ messages: [{ role: "user", content: "replacement" }] }))
			else await DELETE(makeEvent())

			expect(
				db.prepare(`SELECT COUNT(*) AS count FROM session_context_state WHERE session_id = ?`).get(SESSION_ID),
			).toEqual({
				count: 0,
			})
			expect(
				db.prepare(`SELECT COUNT(*) AS count FROM context_snapshots WHERE session_id = ?`).get(SESSION_ID),
			).toEqual({
				count: 0,
			})
		},
	)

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
