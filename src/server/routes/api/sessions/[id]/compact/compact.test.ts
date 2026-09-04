import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"
import { textContent } from "$lib/types/chat"

const compactStoredConversationMock = vi.hoisted(() =>
	vi.fn(() =>
		Promise.resolve({
			storedMessages: [
				{ role: "user" as const, content: "[Previous conversation has been summarized to free up context.]" },
				{ role: "assistant" as const, content: "Summary of our conversation so far:\n\nsummary" },
			],
			wireMessages: [],
		}),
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
const fetchModelContextWindowMock = vi.hoisted(() => vi.fn((): Promise<number | undefined> => Promise.resolve(262_144)))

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
	compactStoredConversation: compactStoredConversationMock,
	resolveEffectiveContextWindow: (configured: number | undefined, discovered: number | undefined) =>
		configured && configured > 0 ? Math.min(configured, discovered ?? configured) : discovered,
}))

vi.mock("$lib/server/core/settings", () => ({
	loadSettings: loadSettingsMock,
}))

vi.mock("$lib/server/integrations/llm", () => ({
	createLLMClient: createLLMClientMock,
	fetchModelContextWindow: fetchModelContextWindowMock,
}))

let stmts: SessionStmts
const { POST } = await import("./route")
const { replaceChatMessagesWithAssistantAnchor } = await import("$lib/server/chat/sessions")
const SESSION_ID = "sess-compact"

beforeAll(async () => {
	const mod = await import("$lib/server/core/user-db")
	stmts = mod.stmts
})

beforeEach(() => {
	compactStoredConversationMock.mockClear()
	loadSettingsMock.mockClear()
	createLLMClientMock.mockClear()
	fetchModelContextWindowMock.mockClear()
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
	it("replaces history and creates the active assistant anchor in one operation", () => {
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("old")), 1001)
		const replacement = [
			{ role: "user" as const, content: textContent("summary marker") },
			{ role: "assistant" as const, content: textContent("summary") },
		]

		const assistantId = replaceChatMessagesWithAssistantAnchor(SESSION_ID, replacement)

		const rows = stmts.loadMessages.all(SESSION_ID) as { id: number; role: string; content: string }[]
		expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "assistant"])
		expect(assistantId).toBe(rows.at(-1)?.id)
		expect(rows.at(-1)?.content).toContain('"parts":[]')
	})

	it("compacts saved messages and replaces the session history", async () => {
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("older question")), 1001)
		stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("older answer")), 1002)
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("latest question")), 1003)
		stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("latest answer")), 1004)

		const response = await POST(makeEvent())
		expect(response.status).toBe(200)
		expect(compactStoredConversationMock).toHaveBeenCalledWith(
			{ client: true },
			"model",
			[
				{ role: "user", content: textContent("older question") },
				{ role: "assistant", content: textContent("older answer") },
				{ role: "user", content: textContent("latest question") },
				{ role: "assistant", content: textContent("latest answer") },
			],
			expect.any(AbortSignal),
			{
				contextWindow: 262_144,
				keepRecentTokens: 16_000,
				summaryMaxTokens: 8_000,
			},
		)
		const rows = stmts.loadMessages.all(SESSION_ID) as { role: string; content: string }[]
		expect(rows.map((row) => row.role)).toEqual(["user", "assistant"])
		expect(rows[1].content).toContain("summary")
	})

	it("does not call the model for an empty session", async () => {
		await POST(makeEvent())
		expect(compactStoredConversationMock).not.toHaveBeenCalled()
		expect(fetchModelContextWindowMock).not.toHaveBeenCalled()
		const rows = stmts.loadMessages.all(SESSION_ID)
		expect(rows).toEqual([])
	})

	it("refuses to replace a session's only user request", async () => {
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("keep this exact")), 1001)

		await expect(POST(makeEvent())).rejects.toMatchObject({ status: 409 })
		expect(compactStoredConversationMock).not.toHaveBeenCalled()
		expect(fetchModelContextWindowMock).not.toHaveBeenCalled()
		const rows = stmts.loadMessages.all(SESSION_ID) as { role: string; content: string }[]
		expect(rows).toHaveLength(1)
		expect(rows[0].content).toContain("keep this exact")
	})

	it("fails closed when no model window or trusted override is available", async () => {
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("older question")), 1001)
		stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("older answer")), 1002)
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("latest question")), 1003)
		fetchModelContextWindowMock.mockResolvedValueOnce(undefined)

		await expect(POST(makeEvent())).rejects.toMatchObject({ status: 503 })
		expect(compactStoredConversationMock).not.toHaveBeenCalled()
	})
})
