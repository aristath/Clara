import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"
import { textContent } from "$lib/types/chat"

const compactConversationMock = vi.hoisted(() =>
	vi.fn(() =>
		Promise.resolve([
			{ role: "user" as const, content: "[Previous conversation has been summarized to free up context.]" },
			{ role: "assistant" as const, content: "Summary of our conversation so far:\n\nsummary" },
		]),
	),
)
const loadSettingsMock = vi.hoisted(() =>
	vi.fn(() =>
		Promise.resolve({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
			defaultModel: "model",
		}),
	),
)
const createLLMClientMock = vi.hoisted(() => vi.fn(() => ({ client: true })))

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

vi.mock("$lib/server/chat/compaction", () => ({
	compactConversation: compactConversationMock,
}))

vi.mock("$lib/server/core/settings", () => ({
	loadSettings: loadSettingsMock,
}))

vi.mock("$lib/server/integrations/llm", () => ({
	createLLMClient: createLLMClientMock,
}))

let stmts: SessionStmts
const { POST } = await import("./route")
const SESSION_ID = "sess-compact"

beforeAll(async () => {
	const mod = await import("$lib/server/core/user-db")
	stmts = mod.stmts
})

beforeEach(() => {
	compactConversationMock.mockClear()
	loadSettingsMock.mockClear()
	createLLMClientMock.mockClear()
	stmts.deleteMessages.run(SESSION_ID)
	stmts.deleteSession.run(SESSION_ID)
	stmts.insertSession.run(SESSION_ID, "Test", 1000, 1000, null)
})

function makeEvent() {
	return {
		params: { id: SESSION_ID } as Record<string, string>,
		request: new Request("http://test/api/sessions/sess-compact/compact", { method: "POST" }),
	} as unknown as Parameters<typeof POST>[0]
}

describe("session compact route", () => {
	it("compacts saved messages and replaces the session history", async () => {
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("hello")), 1001)
		stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("hi")), 1002)

		const response = await POST(makeEvent())
		expect(response.status).toBe(200)
		expect(compactConversationMock).toHaveBeenCalledWith(
			{ client: true },
			"model",
			[
				{ role: "user", content: "hello" },
				{ role: "assistant", content: "hi" },
			],
			"",
			expect.any(AbortSignal),
		)
		const rows = stmts.loadMessages.all(SESSION_ID) as { role: string; content: string }[]
		expect(rows.map((row) => row.role)).toEqual(["user", "assistant"])
		expect(rows[1].content).toContain("summary")
	})

	it("does not call the model for an empty session", async () => {
		await POST(makeEvent())
		expect(compactConversationMock).not.toHaveBeenCalled()
		const rows = stmts.loadMessages.all(SESSION_ID)
		expect(rows).toEqual([])
	})
})
