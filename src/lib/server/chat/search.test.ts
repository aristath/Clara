import { afterEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { createSessionsDb } from "../core/user-db"
import { EmbeddingBatchTooLargeError, type EmbeddingConfig } from "../embeddings"
import { formatPreviousChatResults, indexRecentMessages, readChatEmbeddingStats, searchPreviousChats } from "./search"
import { serializeContent, textContent } from "$lib/types/chat"
import type { Settings } from "$lib/types/settings"
import { autonomySessionMetadata } from "./internal-sessions"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
	memoryStore: {
		mem0: {
			embeddingBaseUrl: "http://127.0.0.1:18200/v1",
			embeddingApiKey: "local",
			embeddingModel: "test-embedding",
			embeddingDims: 2,
		},
	},
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

function fakeEmbed(texts: string[]): Promise<number[][]> {
	return Promise.resolve(
		texts.map((text) => {
			const lower = text.toLowerCase()
			if (lower.includes("yellow") || lower.includes("curtain") || lower.includes("living room")) return [1, 0]
			if (lower.includes("coffee")) return [0.4, 0.1]
			return [0, 1]
		}),
	)
}

describe("searchPreviousChats", () => {
	it("indexes and returns autonomy transcripts", async () => {
		const { db, stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("autonomy", "Generic autonomy", now, now, null)
		stmts.updateSessionMeta.run(JSON.stringify(autonomySessionMetadata("generic", "clara")), now, "autonomy")
		stmts.insertMessage.run(
			"autonomy",
			"assistant",
			serializeContent(textContent("Unique autonomy transcript about yellow curtains.")),
			now,
		)

		const results = await searchPreviousChats(settings, "yellow curtains", {
			stmts,
			embedTexts: fakeEmbed,
			indexBefore: now + 1000,
		})

		expect(results).toMatchObject([{ sessionId: "autonomy", sessionName: "Generic autonomy" }])
		expect(readChatEmbeddingStats({ database: db, settings })).toMatchObject({ messages: 1, embeddings: 1 })
		db.close()
	})

	it("keeps system notifications searchable as read-only history", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("system_notifications", "system_notifications", now, now, null)
		stmts.insertMessage.run(
			"system_notifications",
			"assistant",
			serializeContent(textContent("Your passport appointment is next Wednesday.")),
			now,
		)

		const results = await searchPreviousChats(settings, "passport appointment Wednesday", {
			stmts,
			embedTexts: fakeEmbed,
			indexBefore: now + 1000,
		})

		expect(results).toMatchObject([{ sessionId: "system_notifications", sessionName: "system_notifications" }])
	})
	it("indexes recent messages and returns matching snippets, including archived sessions", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Living room redesign", now, now, null)
		stmts.updateSessionArchive.run(now + 100, now + 100, "s1")
		stmts.insertMessage.run(
			"s1",
			"user",
			serializeContent(
				textContent("I like the lighting of yellow curtains, but yellow may not suit my living room."),
			),
			now,
		)
		stmts.insertMessage.run(
			"s1",
			"assistant",
			serializeContent(textContent("Warm indirect lighting may fit better than yellow fabric.")),
			now + 1,
		)
		stmts.insertSession.run("s2", "Weather", now, now, null)
		stmts.insertMessage.run(
			"s2",
			"user",
			serializeContent(textContent("The forecast says it will rain tomorrow.")),
			now + 2,
		)

		const results = await searchPreviousChats(settings, "living room yellow options", {
			stmts,
			embedTexts: fakeEmbed,
			limit: 2,
			indexBefore: now + 10_000,
		})

		expect(results[0].sessionName).toBe("Living room redesign")
		expect(results[0].snippet).toContain("yellow curtains")
		expect(formatPreviousChatResults(results)).toContain("not curated long-term memories")
		expect(formatPreviousChatResults(results)).toContain(`Exact message ID: #${results[0].messageId}`)
		expect(formatPreviousChatResults(results)).toContain(`Session ID: ${results[0].sessionId}`)
	})

	it("does not search tiny acknowledgements", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const results = await searchPreviousChats(settings, "ok", {
			stmts,
			embedTexts: fakeEmbed,
		})
		expect(results).toEqual([])
	})

	it("falls back to local full-text search when embeddings are unavailable", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Curtain plan", now, now, null)
		const message = stmts.insertMessage.run(
			"s1",
			"user",
			serializeContent(textContent("Use ochre curtains in the reading room")),
			now,
		)

		const results = await searchPreviousChats(settings, "ochre reading room", {
			stmts,
			embedTexts: () => Promise.reject(new Error("embedding service offline")),
			indexBefore: now + 10_000,
		})

		expect(results).toMatchObject([
			{ messageId: Number(message.lastInsertRowid), sessionId: "s1", sessionName: "Curtain plan" },
		])
	})

	it("adds unembedded lexical matches after semantic results", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Mixed index", now, now, null)
		const semantic = stmts.insertMessage.run("s1", "user", "semantic-only message", now)
		const lexical = stmts.insertMessage.run("s1", "assistant", "ochre reading room details", now + 1)
		const vector = Buffer.alloc(8)
		vector.writeFloatLE(0, 0)
		vector.writeFloatLE(1, 4)
		stmts.upsertMessageEmbedding.run(
			semantic.lastInsertRowid,
			"test-embedding",
			2,
			vector,
			createHash("sha256").update("semantic-only message").digest("hex"),
			now,
		)

		const results = await searchPreviousChats(settings, "ochre reading room", {
			stmts,
			embedTexts: fakeEmbed,
			indexBatch: 0,
			limit: 2,
		})

		expect(results.map((result) => result.messageId)).toEqual([
			Number(semantic.lastInsertRowid),
			Number(lexical.lastInsertRowid),
		])
	})

	it("does not index or return private conversations", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("private", "Private plans", now, now, null)
		stmts.updateSessionMeta.run(JSON.stringify({ privacy: { private: true } }), now, "private")
		stmts.insertMessage.run(
			"private",
			"user",
			serializeContent(textContent("yellow curtains in the living room")),
			now,
		)

		const results = await searchPreviousChats(settings, "yellow living room", {
			stmts,
			embedTexts: fakeEmbed,
			indexBefore: now + 10_000,
		})

		expect(results).toEqual([])
		expect(stmts.listSearchableMessageEmbeddings.all(10)).toEqual([])
	})

	it("uses the configured Mem0 embedding endpoint for previous-chat search", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		const seenConfigs: unknown[] = []
		stmts.insertSession.run("s1", "Configured embeddings", now, now, null)
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("yellow curtains in the living room")), now)

		await searchPreviousChats(settings, "yellow living room", {
			stmts,
			embedTexts: async (texts, config) => {
				seenConfigs.push(config)
				return fakeEmbed(texts)
			},
			limit: 1,
			indexBefore: now + 10_000,
		})

		expect(seenConfigs[0]).toEqual({
			baseUrl: "http://127.0.0.1:18200/v1",
			apiKey: "local",
			model: "test-embedding",
			dimensions: 2,
			timeoutMs: 8000,
		})
	})

	it("falls back locally when previous-chat embedding requests time out", async () => {
		vi.useFakeTimers()
		const { stmts } = createSessionsDb(":memory:")
		const fetchMock = vi.fn(
			(_url: string, init?: RequestInit) =>
				new Promise<never>((_resolve, reject) => {
					const signal = init?.signal
					if (signal instanceof AbortSignal) {
						signal.addEventListener("abort", () => reject(new Error("aborted")))
					}
				}),
		)
		vi.stubGlobal("fetch", fetchMock)

		const promise = searchPreviousChats(
			{
				...settings,
				memoryContext: { timeoutMs: 100 },
			},
			"yellow living room",
			{
				stmts,
				indexBatch: 0,
			},
		)
		await vi.advanceTimersByTimeAsync(100)

		await expect(promise).resolves.toEqual([])
		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(init.signal).toBeInstanceOf(AbortSignal)
	})

	it("splits embedding batches when the local server rejects a large request", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Batch split", now, now, null)
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("yellow curtains in the living room")), now)
		stmts.insertMessage.run(
			"s1",
			"assistant",
			serializeContent(textContent("warm fabric and indirect lighting")),
			now + 1,
		)
		let calls = 0
		const flakyEmbed = async (texts: string[]) => {
			calls++
			if (texts.length > 1) throw new EmbeddingBatchTooLargeError()
			return fakeEmbed(texts)
		}

		const results = await searchPreviousChats(settings, "yellow living room", {
			stmts,
			embedTexts: flakyEmbed,
			limit: 1,
			indexBefore: now + 10_000,
		})

		expect(results).toHaveLength(1)
		expect(calls).toBeGreaterThan(2)
	})

	it("keeps scanning until it finds older messages that need embeddings", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		const embeddingSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingDims: 2,
				},
			},
		}
		stmts.insertSession.run("s1", "Backlog", now, now, null)
		const oldMessage = stmts.insertMessage.run(
			"s1",
			"user",
			serializeContent(textContent("yellow curtains still need indexing")),
			now,
		)
		const indexedOne = stmts.insertMessage.run(
			"s1",
			"user",
			serializeContent(textContent("newer indexed coffee note")),
			now + 1,
		)
		const indexedTwo = stmts.insertMessage.run(
			"s1",
			"user",
			serializeContent(textContent("newest indexed weather note")),
			now + 2,
		)
		for (const [id, text] of [
			[indexedOne.lastInsertRowid, "newer indexed coffee note"],
			[indexedTwo.lastInsertRowid, "newest indexed weather note"],
		] as const) {
			const vector = Buffer.alloc(8)
			vector.writeFloatLE(1, 0)
			vector.writeFloatLE(0, 4)
			stmts.upsertMessageEmbedding.run(
				id,
				"test-embedding",
				2,
				vector,
				createHash("sha256").update(text).digest("hex"),
				now,
			)
		}

		const result = await indexRecentMessages(embeddingSettings, {
			stmts,
			limit: 1,
			before: now + 10_000,
			embedTexts: fakeEmbed,
		})

		expect(result).toEqual({ indexed: 1, skipped: 2 })
		const rows = stmts.listSearchableMessageEmbeddings.all(10) as { id: number }[]
		expect(rows.map((row) => row.id)).toContain(Number(oldMessage.lastInsertRowid))
	})

	it("reindexes messages when embedding dimensions change for the same model", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Embedding dimensions", now, now, null)
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("yellow curtains in the living room")), now)
		const embedTexts = vi.fn((texts: string[], config: EmbeddingConfig) =>
			Promise.resolve(
				texts.map(() => Array.from({ length: config.dimensions ?? 1 }, (_value, index) => index + 1)),
			),
		)
		const oneDimensionalSettings: Settings = {
			...settings,
			memoryStore: { mem0: { ...settings.memoryStore?.mem0, embeddingDims: 1 } },
		}
		const twoDimensionalSettings: Settings = {
			...settings,
			memoryStore: { mem0: { ...settings.memoryStore?.mem0, embeddingDims: 2 } },
		}

		const first = await indexRecentMessages(oneDimensionalSettings, {
			stmts,
			embedTexts,
			before: now + 10_000,
		})
		const second = await indexRecentMessages(twoDimensionalSettings, {
			stmts,
			embedTexts,
			before: now + 10_000,
		})

		expect(first).toEqual({ indexed: 1, skipped: 0 })
		expect(second).toEqual({ indexed: 1, skipped: 0 })
		const rows = stmts.listSearchableMessageEmbeddings.all(10) as { dim: number }[]
		expect(rows[0].dim).toBe(2)
		expect(embedTexts).toHaveBeenCalledTimes(2)
	})
})

describe("readChatEmbeddingStats", () => {
	it("measures coverage only across messages eligible for embedding", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("public", "Public", now, now, null)
		const embedded = stmts.insertMessage.run("public", "user", "This message has an embedding.", now)
		stmts.insertMessage.run("public", "assistant", "This message still needs an embedding.", now + 1)
		stmts.insertMessage.run("public", "user", "Thanks", now + 2)
		db.prepare(
			`INSERT INTO messages (session_id, role, content, kind, state, created_at)
			 VALUES ('public', 'assistant', 'Internal summary text', 'summary', 'final', ?)`,
		).run(now + 3)
		db.prepare(
			`INSERT INTO messages (session_id, role, content, kind, state, created_at)
			 VALUES ('public', 'assistant', ?, 'raw', 'final', ?)`,
		).run(
			JSON.stringify({
				version: 2,
				parts: [{ type: "tool_call", id: "tool-1", name: "set_status", args: {} }],
			}),
			now + 4,
		)
		stmts.insertSession.run("private", "Private", now, now, null)
		stmts.updateSessionMeta.run(JSON.stringify({ privacy: { private: true } }), now, "private")
		stmts.insertMessage.run("private", "user", "Private messages are excluded from coverage.", now + 5)
		stmts.upsertMessageEmbedding.run(
			embedded.lastInsertRowid,
			"test-embedding",
			2,
			Buffer.alloc(8),
			createHash("sha256").update("This message has an embedding.").digest("hex"),
			now,
		)

		expect(
			readChatEmbeddingStats({
				database: db,
				settings: {
					...settings,
					memoryStore: {
						mem0: {
							embeddingModel: "test-embedding",
							embeddingDims: 2,
						},
					},
				},
			}),
		).toMatchObject({ messages: 2, embeddings: 1, coverage: 50 })
	})

	it("does not count stale embeddings as current coverage", () => {
		const { db, stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("public", "Public", now, now, null)
		const message = stmts.insertMessage.run("public", "user", "This message has changed.", now)
		stmts.upsertMessageEmbedding.run(message.lastInsertRowid, "old-model", 2, Buffer.alloc(8), "old-hash", now)

		expect(
			readChatEmbeddingStats({
				database: db,
				settings: {
					...settings,
					memoryStore: { mem0: { embeddingModel: "current-model", embeddingDims: 2 } },
				},
			}),
		).toMatchObject({ messages: 1, embeddings: 0, coverage: 0 })
	})
})
