import { afterEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { createSessionsDb } from "../core/user-db"
import { EmbeddingBatchTooLargeError, type EmbeddingConfig } from "../embeddings"
import { formatPreviousChatResults, indexRecentMessages, searchPreviousChats } from "./search"
import { serializeContent, textContent } from "$lib/types/chat"
import type { Settings } from "$lib/types/settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
	memoryStore: {
		mem0: {
			embeddingBaseUrl: "http://127.0.0.1:8091/v1",
			embeddingApiKey: "local",
			embeddingModel: "test-embedding",
		},
	},
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

function fakeEmbed(texts: string[]): Promise<number[][]> {
	return Promise.resolve(texts.map((text) => {
		const lower = text.toLowerCase()
		if (lower.includes("yellow") || lower.includes("curtain") || lower.includes("living room")) return [1, 0]
		if (lower.includes("coffee")) return [0.4, 0.1]
		return [0, 1]
	}))
}

describe("searchPreviousChats", () => {
	it("indexes recent messages and returns matching snippets, including archived sessions", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Living room redesign", now, now, null)
		stmts.updateSessionArchive.run(now + 100, now + 100, "s1")
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("I like the lighting of yellow curtains, but yellow may not suit my living room.")), now)
		stmts.insertMessage.run("s1", "assistant", serializeContent(textContent("Warm indirect lighting may fit better than yellow fabric.")), now + 1)
		stmts.insertSession.run("s2", "Weather", now, now, null)
		stmts.insertMessage.run("s2", "user", serializeContent(textContent("The forecast says it will rain tomorrow.")), now + 2)

		const results = await searchPreviousChats(settings, "living room yellow options", {
			stmts,
			embedTexts: fakeEmbed,
			limit: 2,
			indexBefore: now + 10_000,
		})

		expect(results[0].sessionName).toBe("Living room redesign")
		expect(results[0].snippet).toContain("yellow curtains")
		expect(formatPreviousChatResults(results)).toContain("not curated long-term memories")
	})

	it("does not search tiny acknowledgements", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const results = await searchPreviousChats(settings, "ok", {
			stmts,
			embedTexts: fakeEmbed,
		})
		expect(results).toEqual([])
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
			baseUrl: "http://127.0.0.1:8091/v1",
			apiKey: "local",
			model: "test-embedding",
			dimensions: 768,
			timeoutMs: 8000,
		})
	})

	it("uses the previous-chat embedding timeout independently of memory-context lookups", async () => {
		vi.useFakeTimers()
		const { stmts } = createSessionsDb(":memory:")
		const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<never>((_resolve, reject) => {
			const signal = init?.signal
			if (signal instanceof AbortSignal) {
				signal.addEventListener("abort", () => reject(new Error("aborted")))
			}
		}))
		vi.stubGlobal("fetch", fetchMock)

		const promise = searchPreviousChats({
			...settings,
			memoryContext: { timeoutMs: 100 },
		}, "yellow living room", {
			stmts,
			indexBatch: 0,
		})
		const assertion = expect(promise).rejects.toThrow("Embedding request timed out after 8000ms")
		await vi.advanceTimersByTimeAsync(8000)

		await assertion
		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(init.signal).toBeInstanceOf(AbortSignal)
	})

	it("splits embedding batches when the local server rejects a large request", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Batch split", now, now, null)
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("yellow curtains in the living room")), now)
		stmts.insertMessage.run("s1", "assistant", serializeContent(textContent("warm fabric and indirect lighting")), now + 1)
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

	it("indexes recent chat embeddings in bounded batches", async () => {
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
		stmts.insertSession.run("s1", "Bounded batches", now, now, null)
		for (let index = 0; index < 20; index++) {
			stmts.insertMessage.run("s1", "user", serializeContent(textContent(`yellow curtains batch item ${index}`)), now + index)
		}
		const batchSizes: number[] = []

		const result = await indexRecentMessages(embeddingSettings, {
			stmts,
			limit: 20,
			before: now + 10_000,
			embedTexts: async (texts) => {
				batchSizes.push(texts.length)
				return fakeEmbed(texts)
			},
		})

		expect(result).toEqual({ indexed: 20, skipped: 0 })
		expect(batchSizes).toEqual([4, 4, 4, 4, 4])
	})

	it("keeps foreground search indexing small", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now() - 60_000
		const embeddingSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingDims: 2,
				},
			},
		}
		stmts.insertSession.run("s1", "Foreground batches", now, now, null)
		for (let index = 0; index < 20; index++) {
			stmts.insertMessage.run("s1", "user", serializeContent(textContent(`yellow curtains foreground item ${index}`)), now + index)
		}
		const batchSizes: number[] = []

		await searchPreviousChats(embeddingSettings, "yellow curtains", {
			stmts,
			embedTexts: async (texts) => {
				batchSizes.push(texts.length)
				return fakeEmbed(texts)
			},
		})

		expect(batchSizes).toEqual([4, 1])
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
		const oldMessage = stmts.insertMessage.run("s1", "user", serializeContent(textContent("yellow curtains still need indexing")), now)
		const indexedOne = stmts.insertMessage.run("s1", "user", serializeContent(textContent("newer indexed coffee note")), now + 1)
		const indexedTwo = stmts.insertMessage.run("s1", "user", serializeContent(textContent("newest indexed weather note")), now + 2)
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
		const rows = stmts.listSearchableMessageEmbeddings.all(10) as Array<{ id: number }>
		expect(rows.map((row) => row.id)).toContain(Number(oldMessage.lastInsertRowid))
	})

	it("reindexes messages when embedding dimensions change for the same model", async () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = Date.now()
		stmts.insertSession.run("s1", "Embedding dimensions", now, now, null)
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("yellow curtains in the living room")), now)
		const embedTexts = vi.fn(async (texts: string[], config: EmbeddingConfig) =>
			texts.map(() => Array.from({ length: config.dimensions ?? 1 }, (_value, index) => index + 1))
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
		const rows = stmts.listSearchableMessageEmbeddings.all(10) as Array<{ dim: number }>
		expect(rows[0].dim).toBe(2)
		expect(embedTexts).toHaveBeenCalledTimes(2)
	})
})
