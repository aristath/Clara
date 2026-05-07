import { afterEach, describe, expect, it, vi } from "vitest"
import { Mem0MemoryStore } from "./mem0"
import type { Settings } from "$lib/types/settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local-model",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
	memoryStore: {
		mem0: {
			userId: "user-1",
			embeddingDims: 768,
		},
	},
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe("Mem0MemoryStore", () => {
	it("stores curated pgvector content without creating a long-lived Mem0 client", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({
			data: [{ embedding: [0.1, 0.2] }],
		}), { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const memoryFactory = vi.fn()
		const pgClientFactory = vi.fn(() => client)
		const pgSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingBaseUrl: "http://127.0.0.1:8091/v1",
					embeddingApiKey: "local",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new Mem0MemoryStore(pgSettings, memoryFactory as unknown as ConstructorParameters<typeof Mem0MemoryStore>[1], pgClientFactory as ConstructorParameters<typeof Mem0MemoryStore>[2])

		const result = await store.store({
			content: " Durable fact. ",
			tags: ["semantic"],
			metadata: {
				source: "test",
				provenance: {
					source: "external",
					sourceUrl: " https://example.com/fact ",
					confidence: 0.9,
					extra: "ignored",
				},
			},
		})

		expect(result).toMatchObject({ content: "Durable fact.", user_id: "user-1" })
		expect(result.id).toMatch(/^[0-9a-f-]{36}$/)
		expect(memoryFactory).not.toHaveBeenCalled()
		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:8091/v1/embeddings", expect.objectContaining({
			method: "POST",
			body: JSON.stringify({ model: "test-embedding", input: "Durable fact.", dimensions: 2 }),
		}))
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain("INSERT INTO")
		expect(String(sql)).toContain('"assistant_memories"')
		expect(params[0]).toBe(result.id)
		expect(params[1]).toBe("[0.1,0.2]")
		expect(params[2]).toMatchObject({
			source: "test",
			tags: ["semantic"],
			provenance: {
				source: "external",
				sourceUrl: "https://example.com/fact",
				confidence: 0.9,
			},
			data: "Durable fact.",
			user_id: "user-1",
			textLemmatized: "durable fact",
		})
		expect(client.end).toHaveBeenCalled()
	})

	it("marks dedup search results as similarity-eligible only for searchSimilar", async () => {
		const memory = {
			add: vi.fn(),
			search: vi.fn(async () => ({ results: [{ id: "mem-1", memory: "Durable fact.", score: 0.94 }] })),
			getAll: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
			vectorStore: { close: vi.fn(async () => undefined) },
			db: { close: vi.fn(() => undefined) },
		}
		const sdkSearchSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					vectorStoreProvider: "memory",
				},
			},
		}
		const store = new Mem0MemoryStore(sdkSearchSettings, () => memory)

		const contextMatches = await store.search("fact", { limit: 3 })
		const dedupMatches = await store.searchSimilar("fact", { limit: 3, minSimilarity: 0.9 })

		expect(contextMatches[0]).toMatchObject({ relevance: 0.94, similarity: null })
		expect(dedupMatches[0]).toMatchObject({ relevance: 0.94, similarity: 0.94 })
		expect(memory.search).toHaveBeenLastCalledWith("fact", {
			topK: 3,
			threshold: 0.9,
			filters: { user_id: "user-1" },
		})
		expect(memory.vectorStore.close).toHaveBeenCalledTimes(2)
		expect(memory.db.close).toHaveBeenCalledTimes(2)
	})

	it("queries pgvector directly so cosine distance becomes normalized similarity", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({
			data: [{ embedding: [0.1, 0.2] }],
		}), { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		const memory = {
			add: vi.fn(),
			search: vi.fn(),
			getAll: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
		}
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({
				rows: [{
					id: "mem-1",
					similarity: "0.93",
					payload: {
						data: "Durable fact.",
						primary_sector: "semantic",
						tags: ["fact"],
						user_id: "user-1",
						hash: "hash",
						textLemmatized: "durable fact",
						createdAt: "2026-05-01T00:00:00.000Z",
					},
				}],
			})),
			end: vi.fn(async () => undefined),
		}
		const pgClientFactory = vi.fn(() => client)
		const pgSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingBaseUrl: "http://127.0.0.1:8091/v1",
					embeddingApiKey: "local",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new Mem0MemoryStore(pgSettings, () => memory, pgClientFactory as ConstructorParameters<typeof Mem0MemoryStore>[2])

		const matches = await store.searchSimilar("fact", { limit: 3, minSimilarity: 0.9, sector: "semantic" })

		expect(matches).toEqual([{
			id: "mem-1",
			content: "Durable fact.",
			primary_sector: "semantic",
			tags: ["fact"],
			metadata: { primary_sector: "semantic", tags: ["fact"] },
			created_at: Date.parse("2026-05-01T00:00:00.000Z"),
			updated_at: null,
			last_seen_at: null,
			salience: null,
			decay_lambda: null,
			version: null,
			relevance: 0.93,
			similarity: 0.93,
		}])
		expect(memory.search).not.toHaveBeenCalled()
		expect(fetchMock).toHaveBeenCalledWith("http://127.0.0.1:8091/v1/embeddings", expect.objectContaining({
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer local",
			},
			body: JSON.stringify({ model: "test-embedding", input: "fact", dimensions: 2 }),
		}))
		expect(pgClientFactory).toHaveBeenCalledWith(expect.objectContaining({
			database: "assistant_memories",
			user: "assistant",
			host: "127.0.0.1",
			port: 5432,
		}))
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain('FROM "assistant_memories"')
		expect(String(sql)).toContain("payload->>'user_id' = $2")
		expect(String(sql)).toContain("payload->>'primary_sector' = $3")
		expect(String(sql)).toContain("1 - (vector <=> $1::vector) >= $4")
		expect(params).toEqual(["[0.1,0.2]", "user-1", "semantic", 0.9, 3])
		expect(client.end).toHaveBeenCalled()
	})

	it("times out pgvector embedding requests using the search timeout", async () => {
		vi.useFakeTimers()
		const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<never>((_resolve, reject) => {
			const signal = init?.signal
			if (signal instanceof AbortSignal) {
				signal.addEventListener("abort", () => reject(new Error("aborted")))
			}
		}))
		vi.stubGlobal("fetch", fetchMock)
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const pgSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingBaseUrl: "http://127.0.0.1:8091/v1",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new Mem0MemoryStore(pgSettings, undefined, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[2])

		const promise = store.searchSimilar("fact", { timeoutMs: 50 })
		const assertion = expect(promise).rejects.toThrow("Mem0 embedding request timed out after 50ms")
		await vi.advanceTimersByTimeAsync(50)

		await assertion
		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(init.signal).toBeInstanceOf(AbortSignal)
		expect(client.connect).not.toHaveBeenCalled()
		expect(client.end).not.toHaveBeenCalled()
	})

	it("reinforces pgvector memories without using the Mem0 SDK", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-05-07T12:00:00.000Z"))
		const memoryFactory = vi.fn(() => {
			throw new Error("SDK should not be used for pgvector reinforcement")
		})
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn()
				.mockResolvedValueOnce({
					rows: [{
						id: "mem-1",
						payload: {
							data: "Durable fact.",
							user_id: "user-1",
							salience: 0.4,
							createdAt: "2026-05-01T00:00:00.000Z",
						},
					}],
				})
				.mockResolvedValueOnce({ rows: [] }),
			end: vi.fn(async () => undefined),
		}
		const store = new Mem0MemoryStore(settings, memoryFactory as unknown as ConstructorParameters<typeof Mem0MemoryStore>[1], (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[2])

		await store.reinforce("mem-1", 0.2)

		expect(memoryFactory).not.toHaveBeenCalled()
		expect(client.query).toHaveBeenCalledTimes(2)
		const [selectSql, selectParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(selectSql)).toContain("SELECT id::text AS id, payload")
		expect(selectParams).toEqual(["mem-1", "user-1"])
		const [updateSql, updateParams] = client.query.mock.calls[1] as unknown as [string, unknown[]]
		expect(String(updateSql)).toContain("UPDATE \"assistant_memories\"")
		expect(updateParams.slice(0, 2)).toEqual(["mem-1", "user-1"])
		const payload = updateParams[2] as Record<string, unknown>
		expect(payload).toMatchObject({
			data: "Durable fact.",
			user_id: "user-1",
			createdAt: "2026-05-01T00:00:00.000Z",
			last_seen_at: "2026-05-07T12:00:00.000Z",
			updatedAt: "2026-05-07T12:00:00.000Z",
		})
		expect(payload.salience).toBeCloseTo(0.6)
		expect(client.end).toHaveBeenCalled()
	})

	it("times out Mem0 SDK searches and still closes the SDK runtime", async () => {
		vi.useFakeTimers()
		const memory = {
			add: vi.fn(),
			search: vi.fn(() => new Promise<never>(() => undefined)),
			getAll: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
			vectorStore: { close: vi.fn(async () => undefined) },
			db: { close: vi.fn(() => undefined) },
		}
		const sdkSearchSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					vectorStoreProvider: "memory",
				},
			},
		}
		const store = new Mem0MemoryStore(sdkSearchSettings, () => memory)

		const promise = store.search("fact", { timeoutMs: 50 })
		const assertion = expect(promise).rejects.toThrow("Mem0 search timed out after 50ms")
		await vi.advanceTimersByTimeAsync(50)

		await assertion
		expect(memory.vectorStore.close).toHaveBeenCalledTimes(1)
		expect(memory.db.close).toHaveBeenCalledTimes(1)
	})

	it("lists pgvector memories directly with scoped clients", async () => {
		const memory = {
			add: vi.fn(),
			search: vi.fn(),
			getAll: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
		}
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn()
				.mockResolvedValueOnce({
					rows: [{
						id: "mem-1",
						payload: {
							data: "Durable fact.",
							primary_sector: "semantic",
							tags: ["fact"],
							user_id: "user-1",
							createdAt: "2026-05-01T00:00:00.000Z",
						},
					}],
				})
				.mockResolvedValueOnce({ rows: [{ count: "1" }] }),
			end: vi.fn(async () => undefined),
		}
		const store = new Mem0MemoryStore(settings, () => memory, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[2])

		const result = await store.list({ limit: 5, offset: 10, sector: "semantic" })

		expect(result).toEqual({
			items: [{
				id: "mem-1",
				content: "Durable fact.",
				primary_sector: "semantic",
				tags: ["fact"],
				metadata: { primary_sector: "semantic", tags: ["fact"] },
				created_at: Date.parse("2026-05-01T00:00:00.000Z"),
				updated_at: null,
				last_seen_at: null,
				salience: null,
				decay_lambda: null,
				version: null,
			}],
			total: 1,
			source: "mem0",
		})
		expect(memory.getAll).not.toHaveBeenCalled()
		expect(client.query).toHaveBeenCalledTimes(2)
		const [listSql, listParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(listSql)).toContain("LIMIT $3 OFFSET $4")
		expect(listParams).toEqual(["user-1", "semantic", 5, 10])
		expect(client.end).toHaveBeenCalled()
	})

	it("reads pgvector stats directly with scoped clients", async () => {
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn()
				.mockResolvedValueOnce({
					rows: [{
						total: "42",
						recent: "7",
						salience_count: "2",
						avg_salience: "0.75",
						min_salience: "0.5",
						max_salience: "1",
						avg_lambda: "0.03",
					}],
				})
				.mockResolvedValueOnce({
					rows: [
						{ sector: "macro", count: "30" },
						{ sector: "semantic", count: "12" },
					],
				}),
			end: vi.fn(async () => undefined),
		}
		const store = new Mem0MemoryStore(settings, () => {
			throw new Error("SDK should not be used for pgvector stats")
		}, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[2])

		const stats = await store.stats()

		expect(stats).toEqual({
			totalMemories: 42,
			recentMemories: 7,
			sectorCounts: { macro: 30, semantic: 12 },
			avgSalience: "0.750",
			decayStats: {
				total: 2,
				avgLambda: "0.030",
				minSalience: "0.500",
				maxSalience: "1.000",
			},
			source: "mem0",
		})
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain('FROM "assistant_memories"')
		expect(String(sql)).toContain("payload->>'user_id' = $1")
		expect(params[0]).toBe("user-1")
		const [sectorSql, sectorParams] = client.query.mock.calls[1] as unknown as [string, unknown[]]
		expect(String(sectorSql)).toContain("GROUP BY sector")
		expect(sectorParams).toEqual(["user-1"])
		expect(client.end).toHaveBeenCalled()
	})

	it("projects pgvector memories for the visual map", async () => {
		const memory = {
			add: vi.fn(),
			search: vi.fn(),
			getAll: vi.fn(),
			get: vi.fn(),
			delete: vi.fn(),
		}
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn()
				.mockResolvedValueOnce({
					rows: [{
						count: "3",
						created: "2026-05-01T00:00:00.000Z",
						updated: "",
						min_dim: "3",
						max_dim: "3",
						vector_bytes: "21",
						max_id: "mem-3",
					}],
				})
				.mockResolvedValueOnce({
					rows: [
						{
							id: "mem-1",
							vector: "[1,0,0]",
							payload: {
								data: "Example Company backlog is a durable moat.",
								primary_sector: "moat",
								tags: ["example-company"],
								user_id: "user-1",
								hash: "internal",
								createdAt: "2026-05-01T00:00:00.000Z",
							},
						},
						{
							id: "mem-2",
							vector: "[0,1,0]",
							payload: {
								data: "Example Company production constraints shape deliveries.",
								primary_sector: "operations",
								user_id: "user-1",
								createdAt: "2026-05-02T00:00:00.000Z",
							},
						},
						{
							id: "mem-3",
							vector: "[0,0,1]",
							payload: {
								data: "Semiconductor cycles can affect industrial demand.",
								primary_sector: "macro",
								user_id: "user-1",
								createdAt: "2026-05-03T00:00:00.000Z",
							},
						},
					],
				}),
			end: vi.fn(async () => undefined),
		}
		const pgClientFactory = vi.fn(() => client)
		const pgSettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingDims: 3,
				},
			},
		}
		const store = new Mem0MemoryStore(pgSettings, () => memory, pgClientFactory as ConstructorParameters<typeof Mem0MemoryStore>[2])

		const projection = await store.projection()

		expect(projection).toMatchObject({
			source: "mem0",
			method: "pca",
			dimensions: 3,
			cacheKey: "mem0:assistant_memories:user-1:3:2026-05-01T00:00:00.000Z::3:3:21:mem-3",
		})
		expect(projection.items).toHaveLength(3)
		expect(projection.items[0]).toMatchObject({
			id: "mem-1",
			content: "Example Company backlog is a durable moat.",
			primary_sector: "moat",
			tags: ["example-company"],
			created_at: Date.parse("2026-05-01T00:00:00.000Z"),
		})
		for (const item of projection.items) {
			expect(Number.isFinite(item.x)).toBe(true)
			expect(Number.isFinite(item.y)).toBe(true)
			expect(item.x).toBeGreaterThanOrEqual(-1)
			expect(item.x).toBeLessThanOrEqual(1)
			expect(item.y).toBeGreaterThanOrEqual(-1)
			expect(item.y).toBeLessThanOrEqual(1)
			expect(item.neighbors.length).toBeGreaterThan(0)
		}
		const [stampSql, stampParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		const [rowsSql, rowsParams] = client.query.mock.calls[1] as unknown as [string, unknown[]]
		expect(String(stampSql)).toContain('FROM "assistant_memories"')
		expect(String(stampSql)).toContain("payload->>'user_id' = $1")
		expect(stampParams).toEqual(["user-1"])
		expect(String(rowsSql)).toContain("vector::text AS vector")
		expect(String(rowsSql)).toContain("LIMIT $2")
		expect(rowsParams).toEqual(["user-1", 2000])
		expect(client.end).toHaveBeenCalled()
	})

	it("lists non-pgvector memories through Mem0 getAll and closes the SDK runtime", async () => {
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
			vectorStore: { close: vi.fn(async () => undefined) },
			db: { close: vi.fn(() => undefined) },
		}
		const memorySettings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					vectorStoreProvider: "memory",
				},
			},
		}
		const store = new Mem0MemoryStore(memorySettings, () => memory)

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
		expect(memory.vectorStore.close).toHaveBeenCalledTimes(1)
		expect(memory.db.close).toHaveBeenCalledTimes(1)
	})
})
