import {
	fixtureSession,
	fixtureRows,
	fixtureSessionChange,
	fixtureMessage,
} from "../../../../../../lib/server/chat/file-test-support"
import { chatStore } from "$lib/server/chat/file-store"
import { markSessionPrivate } from "$lib/server/chat/privacy"
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest"
import { errorStatus, type ChatHistoryReplacement } from "@clara/shared"

vi.mock("$lib/server/core/user-db", async () => {
	const real = await vi.importActual<typeof import("$lib/server/core/user-db")>("$lib/server/core/user-db")
	const handle = real.createUserStateDb(":memory:")
	return {
		createUserStateDb: real.createUserStateDb,
		db: handle.db,
		stmts: handle.stmts,
		getUserStateHandle: () => handle,
	}
})

let files: ReturnType<typeof chatStore>

beforeAll(() => {
	files = chatStore()
})

const { DELETE, GET, POST, PUT, PATCH } = await import("./route")

it("returns the send receipt even after a queued turn finishes", async () => {
	const response = await POST(makeEvent({ role: "user", content: "receipt request" }))
	const message = (await response.json()) as { id: number }
	files.updateMessage(SESSION_ID, message.id, (m) => {
		m.request_id = "completed-receipt"
	})
	try {
		const result = await GET(makeEvent())
		const saved = (await result.json()) as { id: number; request_id?: string }[]
		expect(saved.find((row) => row.id === message.id)?.request_id).toBe("completed-receipt")
	} finally {
		files.updateMessage(SESSION_ID, message.id, (m) => {
			delete m.request_id
		})
	}
})

const SESSION_ID = "sess-1"

beforeEach(() => {
	files.delete(SESSION_ID)
	fixtureSession(files, SESSION_ID, "Test", 1000, 1000, null)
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
		fixtureSession(files, "system_notifications", "system_notifications", 1, 1, null)
		const read = makeEvent(undefined, "system_notifications")
		const append = makeEvent({ role: "assistant", content: "forbidden" }, "system_notifications")
		const replace = makeEvent({ messages: [] }, "system_notifications")

		expectSyncStatus(() => GET(read), 404)
		await expect(POST(append)).rejects.toMatchObject({ status: 404 })
		await expect(PUT(replace)).rejects.toMatchObject({ status: 404 })
		await expect(PATCH(makeEvent({ messageId: 1, edits: [] }, "system_notifications"))).rejects.toMatchObject({
			status: 404,
		})
		expectSyncStatus(() => DELETE(read), 404)
		expect(fixtureRows(files, "system_notifications")).toEqual([])
		files.delete("system_notifications")
	})
	it("names a new chat from its first message instead of leaving a placeholder", async () => {
		fixtureSessionChange(files, SESSION_ID, { name: "New chat", updated_at: 1000 })
		fixtureSessionChange(files, SESSION_ID, { name_source: "pending" })

		await POST(makeEvent({ role: "user", content: "Compare solar panel quotes for the house" }))

		expect(files.session(SESSION_ID)).toMatchObject({
			name: "Compare solar panel quotes for the house",
			name_source: "fallback",
		})
	})

	it("POST /messages bumps updated_at on the session", async () => {
		await POST(makeEvent({ role: "user", content: "hi" }))
		const row = files.session(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBeGreaterThan(1000)
	})

	it("PUT /messages bumps updated_at on the session", async () => {
		await PUT(makeEvent({ messages: [{ role: "user", content: "a" }] }))
		const row = files.session(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBeGreaterThan(1000)
	})

	it("DELETE /messages deletes all messages and bumps updated_at on the session", async () => {
		await POST(makeEvent({ role: "user", content: "hi" }))
		await DELETE(makeEvent())

		expect(fixtureRows(files, SESSION_ID)).toEqual([])
		const row = files.session(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBeGreaterThan(1000)
	})

	it("GET exposes finalized and durable in-progress raw messages but not empty placeholders", async () => {
		const raw = fixtureMessage(files, SESSION_ID, "user", "visible", 1001)
		const summary = fixtureMessage(files, SESSION_ID, "assistant", "hidden summary", 1002)
		files.update(SESSION_ID, (chat) => {
			chat.messages.find((m) => m.id === summary)!.kind = "summary"
		})
		const unfinished = fixtureMessage(files, SESSION_ID, "assistant", "unfinished", 1003, "streaming")
		fixtureMessage(files, SESSION_ID, "assistant", '{"version":1,"parts":[]}', 1004, "streaming")

		const response = await GET(makeEvent())
		const messages = (await response.json()) as { id: number; content: unknown }[]

		expect(messages.map((message) => message.id)).toEqual([raw, unfinished])
	})

	it.each(["PUT", "DELETE"] as const)(
		"%s changes the file transcript without retaining legacy summaries",
		async (method) => {
			const source = fixtureMessage(files, SESSION_ID, "assistant", "old summary", 1001)
			files.update(SESSION_ID, (chat) => {
				chat.messages.find((m) => m.id === source)!.kind = "summary"
			})
			if (method === "PUT") await PUT(makeEvent({ messages: [{ role: "user", content: "replacement" }] }))
			else await DELETE(makeEvent())
			expect(files.read(SESSION_ID)?.messages.some((m) => m.kind === "summary")).toBe(false)
		},
	)

	it("GET /messages does not modify updated_at", async () => {
		await GET(makeEvent())
		const row = files.session(SESSION_ID) as { updated_at: number }
		expect(row.updated_at).toBe(1000)
	})
})

describe("assistant response corrections", () => {
	it("rejects corrections to locked conversations", async () => {
		const messageId = fixtureMessage(files, SESSION_ID, "assistant", "private response", 1001)
		markSessionPrivate(SESSION_ID, "test-password")
		await expect(
			PATCH(
				makeEvent({ messageId, edits: [{ partIndex: 0, expectedText: "private response", text: "changed" }] }),
			),
		).rejects.toMatchObject({ status: 423 })
	})
	it("returns the canonical corrected transcript without replacing later messages", async () => {
		const id = fixtureMessage(files, SESSION_ID, "assistant", "<think>old</think>wrong", 1001)
		const later = fixtureMessage(files, SESSION_ID, "user", "later", 1002)
		const response = await PATCH(
			makeEvent({
				messageId: id,
				edits: [{ partIndex: 0, expectedText: "<think>old</think>wrong", text: "<think>fixed</think>correct" }],
			}),
		)
		expect(response.status).toBe(200)
		const saved = (await response.json()) as ChatHistoryReplacement
		expect(saved.messages.map((row) => row.id)).toEqual([id, later])
		expect(saved.messages[0].content.parts).toEqual([{ type: "text", text: "<think>fixed</think>correct" }])
	})
	it.each([
		{},
		{ messageId: -1, edits: [] },
		{ messageId: 1, edits: [] },
		{ messageId: 1, edits: [null] },
		{ messageId: 1, edits: [{ partIndex: -1, text: "x", expectedText: "x" }] },
		{ messageId: 1, edits: [{ partIndex: 0, text: 1, expectedText: "x" }] },
		{ messageId: 1, edits: [{ partIndex: 0, text: "x" }] },
		{
			messageId: 1,
			edits: [
				{ partIndex: 0, text: "x", expectedText: "x" },
				{ partIndex: 0, text: "y", expectedText: "x" },
			],
		},
	])("rejects malformed edits: %j", async (body) => {
		await expect(PATCH(makeEvent(body))).rejects.toMatchObject({ status: 400 })
	})
	it("rejects non-assistant, unfinished, foreign and non-text targets", async () => {
		const user = fixtureMessage(files, SESSION_ID, "user", "user", 1001)
		const unfinished = fixtureMessage(files, SESSION_ID, "assistant", "unfinished", 1002, "streaming")
		const tool = fixtureMessage(
			files,
			SESSION_ID,
			"assistant",
			JSON.stringify({ version: 2, parts: [{ type: "tool_result", id: "call", name: "tool", result: "keep" }] }),
			1003,
		)
		for (const [messageId, status] of [
			[user, 400],
			[unfinished, 409],
			[tool, 409],
			[999999, 404],
		]) {
			await expect(
				PATCH(makeEvent({ messageId, edits: [{ partIndex: 0, expectedText: "keep", text: "changed" }] })),
			).rejects.toMatchObject({ status })
		}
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

it("returns canonical retained rows and reactions from the successful write, including newer background content", async () => {
	const first = fixtureMessage(files, SESSION_ID, "user", "Retained", 1001)
	const answer = fixtureMessage(files, SESSION_ID, "assistant", "Older content", 1002)
	const last = fixtureMessage(files, SESSION_ID, "user", "Discarded", 1003)
	const old = files.messages(SESSION_ID)
	files.updateMessage(SESSION_ID, first, (m) => {
		m.reaction = "heart"
		m.request_id = "receipt"
	})
	files.updateMessage(SESSION_ID, answer, (m) => {
		m.content.parts.push({ type: "text", text: "Background result" })
	})
	const response = await PUT(makeEvent({ messages: old.slice(0, 2), expectedLastMessageId: last }))
	expect(response.status).toBe(200)
	const saved = (await response.json()) as ChatHistoryReplacement
	expect(saved.ok).toBe(true)
	expect(saved.messages).toEqual(files.messages(SESSION_ID))
	expect(saved.messages.map((m: { id: number }) => m.id)).toEqual([first, answer])
	expect(saved.messages[0]).toMatchObject({ id: first, created_at: 1001, request_id: "receipt" })
	expect(saved.messages[1].content.parts).toContainEqual({ type: "text", text: "Background result" })
	expect(saved.reactions).toEqual({ [first]: "heart" })
})
