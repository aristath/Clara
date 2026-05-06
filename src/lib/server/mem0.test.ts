import { describe, expect, it, vi } from "vitest"
import { Mem0MemoryStore } from "./mem0"
import type { Settings } from "./settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local-model",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
	memoryStore: {
		backend: "mem0",
		mem0: {
			userId: "user-1",
			embeddingDims: 1536,
		},
	},
}

describe("Mem0MemoryStore", () => {
	it("stores curated content without asking Mem0 to infer by default", async () => {
		const memory = {
			add: vi.fn(async () => ({ results: [{ id: "mem-1", memory: "Durable fact." }] })),
			search: vi.fn(),
			getAll: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
		}
		const memoryFactory = vi.fn(() => memory)
		const store = new Mem0MemoryStore(settings, memoryFactory)

		const result = await store.store({ content: " Durable fact. ", tags: ["semantic"], metadata: { source: "test" } })

		expect(result).toEqual({ id: "mem-1", content: "Durable fact.", user_id: "user-1" })
		expect(memoryFactory).toHaveBeenCalledWith({
			embedder: {
				provider: "openai",
				config: { model: "text-embedding-3-small", embeddingDims: 1536 },
			},
			vectorStore: {
				provider: "pgvector",
				config: {
					host: "127.0.0.1",
					port: 5432,
					dbname: "assistant_memories",
					user: "assistant",
					password: "",
					collectionName: "assistant_memories",
					dimension: 1536,
					embeddingModelDims: 1536,
				},
			},
			llm: {
				provider: "openai",
				config: { apiKey: "local", model: "local-model", baseURL: "http://localhost:8080/v1" },
			},
			disableHistory: true,
		})
		expect(memory.add).toHaveBeenCalledWith("Durable fact.", {
			userId: "user-1",
			metadata: { source: "test", tags: ["semantic"] },
			infer: false,
		})
	})

	it("marks dedup search results as similarity-eligible only for searchSimilar", async () => {
		const memory = {
			add: vi.fn(),
			search: vi.fn(async () => ({ results: [{ id: "mem-1", memory: "Durable fact.", score: 0.94 }] })),
			getAll: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
		}
		const store = new Mem0MemoryStore(settings, () => memory)

		const contextMatches = await store.search("fact", { limit: 3 })
		const dedupMatches = await store.searchSimilar("fact", { limit: 3, minSimilarity: 0.9 })

		expect(contextMatches[0]).toMatchObject({ relevance: 0.94, similarity: null })
		expect(dedupMatches[0]).toMatchObject({ relevance: 0.94, similarity: 0.94 })
		expect(memory.search).toHaveBeenLastCalledWith("fact", {
			topK: 3,
			threshold: 0.9,
			filters: { user_id: "user-1" },
		})
	})

	it("lists scoped memories through Mem0 getAll", async () => {
		const memory = {
			add: vi.fn(),
			search: vi.fn(),
			getAll: vi.fn(async () => ({
				results: [
					{
						id: "mem-1",
						memory: "Durable fact.",
						metadata: { primary_sector: "semantic", salience: 0.8, tags: ["fact"] },
					},
				],
			})),
			get: vi.fn(),
			delete: vi.fn(),
		}
		const store = new Mem0MemoryStore(settings, () => memory)

		const result = await store.list({ limit: 5, offset: 0 })

		expect(result).toEqual({
			items: [{
				id: "mem-1",
				content: "Durable fact.",
				primary_sector: "semantic",
				tags: ["fact"],
				metadata: { primary_sector: "semantic", salience: 0.8, tags: ["fact"] },
				created_at: null,
				updated_at: null,
				last_seen_at: null,
				salience: 0.8,
				decay_lambda: null,
				version: null,
			}],
			total: 1,
			source: "mem0",
		})
		expect(memory.getAll).toHaveBeenCalledWith({
			topK: 10000,
			filters: { user_id: "user-1" },
		})
	})
})
