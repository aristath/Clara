import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"
import { textContent } from "$lib/types/chat"

vi.mock("$lib/server/chat/context-diagnostics", () => ({ recordContextDiagnostic: vi.fn() }))

const compactStoredConversationMock = vi.hoisted(() =>
	vi.fn((_: unknown, __: unknown, messages: { id: number }[], ___?: unknown, ____?: unknown) =>
		Promise.resolve({
			storedMessages: [
				{ role: "user" as const, content: "[Previous conversation has been summarized to free up context.]" },
				{ role: "assistant" as const, content: "Summary of our conversation so far:\n\nsummary" },
			],
			wireMessages: [],
			summaryContent: "summary",
			summaryMode: "semantic" as const,
			sourceMessageIds: messages.slice(0, 2).map((message) => message.id),
			retainedMessageIds: messages.slice(2).map((message) => message.id),
		}),
	),
)
const loadSettingsMock = vi.hoisted(() =>
	vi.fn(() =>
		Promise.resolve({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
			defaultModel: "model",
			contextCompaction: undefined as { model?: string } | undefined,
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
	resolvePlanningContextWindow: (configured: number | undefined, discovered: number | undefined) =>
		(configured && configured > 0 ? Math.min(configured, discovered ?? configured) : discovered) ?? 16_384,
	boundedSummaryMaxTokens: (configured: number) => configured,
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
	it("compacts saved messages without deleting or renumbering raw history", async () => {
		const ids = [
			Number(
				stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("older question")), 1001)
					.lastInsertRowid,
			),
			Number(
				stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("older answer")), 1002)
					.lastInsertRowid,
			),
			Number(
				stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("latest question")), 1003)
					.lastInsertRowid,
			),
			Number(
				stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("latest answer")), 1004)
					.lastInsertRowid,
			),
		]

		const response = await POST(makeEvent())
		expect(response.status).toBe(200)
		expect(compactStoredConversationMock).toHaveBeenCalledWith(
			{ client: true },
			"model",
			[
				{ id: ids[0], kind: "raw", role: "user", content: textContent("older question") },
				{ id: ids[1], kind: "raw", role: "assistant", content: textContent("older answer") },
				{ id: ids[2], kind: "raw", role: "user", content: textContent("latest question") },
				{ id: ids[3], kind: "raw", role: "assistant", content: textContent("latest answer") },
			],
			expect.any(AbortSignal),
			{
				contextWindow: 262_144,
				keepRecentTokens: 16_000,
				summaryMaxTokens: 8_000,
				wireModel: "model",
			},
		)
		const rows = stmts.loadAllMessages.all(SESSION_ID) as { id: number; kind: string; content: string }[]
		expect(rows.filter((row) => row.kind === "raw").map((row) => row.id)).toEqual(ids)
		expect(rows.filter((row) => row.kind === "summary")).toHaveLength(1)
		await expect(response.json()).resolves.toMatchObject({
			summaryIds: [expect.any(Number)],
			coveredThroughMessageId: ids[3],
		})
	})

	it("does not call the model for an empty session", async () => {
		await POST(makeEvent())
		expect(compactStoredConversationMock).not.toHaveBeenCalled()
		expect(fetchModelContextWindowMock).not.toHaveBeenCalled()
		const rows = stmts.loadMessages.all(SESSION_ID)
		expect(rows).toEqual([])
	})

	it("uses the configured compaction model independently of the active chat model", async () => {
		fetchModelContextWindowMock.mockResolvedValueOnce(262_144).mockResolvedValueOnce(16_384)
		loadSettingsMock.mockResolvedValueOnce({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
			defaultModel: "chat-model",
			contextCompaction: { model: "summary-model" },
		})
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("older question")), 1001)
		stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("older answer")), 1002)
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("latest question")), 1003)

		await POST(makeEvent())

		expect(compactStoredConversationMock.mock.calls[0][1]).toBe("summary-model")
		expect(fetchModelContextWindowMock).toHaveBeenLastCalledWith(
			"http://localhost:8080/v1",
			"local",
			"summary-model",
			expect.any(AbortSignal),
		)
		expect(compactStoredConversationMock.mock.calls[0][4]).toMatchObject({
			contextWindow: 16_384,
			wireModel: "chat-model",
		})
	})

	it("recompacts the active summary hierarchy instead of replaying all raw history", async () => {
		const ids = [
			Number(
				stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("one")), 1001).lastInsertRowid,
			),
			Number(
				stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("two")), 1002)
					.lastInsertRowid,
			),
			Number(
				stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("three")), 1003).lastInsertRowid,
			),
			Number(
				stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("four")), 1004)
					.lastInsertRowid,
			),
		]
		const { activateContextSummary } = await import("$lib/server/chat/context-store")
		const { db } = await import("$lib/server/core/user-db")
		const first = activateContextSummary(
			{
				sessionId: SESSION_ID,
				expectedSnapshotId: null,
				content: "first summary",
				sourceMessageIds: ids.slice(0, 2),
				retainedMessageIds: ids.slice(2),
				mode: "semantic",
				hierarchyLevel: 0,
			},
			db,
		)
		const fifth = Number(
			stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("five")), 1005).lastInsertRowid,
		)

		await POST(makeEvent())

		expect(compactStoredConversationMock.mock.calls[0][2]).toEqual([
			{ id: first.summaryMessageId, kind: "summary", role: "assistant", content: textContent("first summary") },
			{ id: ids[2], kind: "raw", role: "user", content: textContent("three") },
			{ id: ids[3], kind: "raw", role: "assistant", content: textContent("four") },
			{ id: fifth, kind: "raw", role: "user", content: textContent("five") },
		])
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

	it("uses a conservative planning window when provider metadata is unavailable", async () => {
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("older question")), 1001)
		stmts.insertMessage.run(SESSION_ID, "assistant", JSON.stringify(textContent("older answer")), 1002)
		stmts.insertMessage.run(SESSION_ID, "user", JSON.stringify(textContent("latest question")), 1003)
		fetchModelContextWindowMock.mockResolvedValueOnce(undefined)

		const response = await POST(makeEvent())
		expect(response.status).toBe(200)
		expect(compactStoredConversationMock.mock.calls[0]?.[4]).toMatchObject({ contextWindow: 16_384 })
	})

	it("adopts the winning snapshot when another compaction commits first", async () => {
		const ids = ["old question", "old answer", "latest"].map((text, index) =>
			Number(
				stmts.insertMessage.run(
					SESSION_ID,
					index === 1 ? "assistant" : "user",
					JSON.stringify(textContent(text)),
					1001 + index,
				).lastInsertRowid,
			),
		)
		compactStoredConversationMock.mockImplementationOnce(async (_client, _model, messages) => {
			const { activateContextSummary } = await import("$lib/server/chat/context-store")
			activateContextSummary({
				sessionId: SESSION_ID,
				expectedSnapshotId: null,
				content: "winner",
				sourceMessageIds: ids.slice(0, 2),
				retainedMessageIds: [ids[2]],
				mode: "semantic",
			})
			return {
				storedMessages: [],
				wireMessages: [],
				summaryContent: "stale",
				summaryMode: "semantic" as const,
				sourceMessageIds: messages.slice(0, 2).map((message) => message.id),
				retainedMessageIds: messages.slice(2).map((message) => message.id),
			}
		})
		const response = await POST(makeEvent())
		expect(response.status).toBe(200)
		expect(compactStoredConversationMock).toHaveBeenCalledOnce()
		await expect(response.json()).resolves.toMatchObject({ summaryIds: [expect.any(Number)] })
	})

	it("does not hide a non-race commit failure", async () => {
		stmts.insertMessage.run(SESSION_ID, "user", "older", 1)
		stmts.insertMessage.run(SESSION_ID, "assistant", "answer", 2)
		stmts.insertMessage.run(SESSION_ID, "user", "latest", 3)
		compactStoredConversationMock.mockResolvedValueOnce({
			storedMessages: [],
			wireMessages: [],
			summaryContent: "bad",
			summaryMode: "semantic",
			sourceMessageIds: [999_999],
			retainedMessageIds: [],
		})
		await expect(POST(makeEvent())).rejects.toThrow("finalized messages")
	})
})
