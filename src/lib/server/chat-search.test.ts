import { describe, expect, it } from "vitest"
import { createSessionsDb } from "./db"
import { formatPreviousChatResults, searchPreviousChats } from "./chat-search"
import { serializeContent, textContent } from "$lib/types/chat"
import type { Settings } from "./settings"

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
		})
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
			if (texts.length > 1) throw new Error("batch too large")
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
})
