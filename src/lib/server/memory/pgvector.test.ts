import { afterEach, describe, expect, it, vi } from "vitest"
import { PgvectorMemoryStore } from "./pgvector"
import type { Settings } from "$lib/types/settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local-model",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
	memoryStore: {
		pgvector: {
			userId: "user-1",
			embeddingDims: 768,
		},
	},
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe("PgvectorMemoryStore", () => {
	it("stores curated pgvector content with scoped pg clients", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({
			data: [{ embedding: [0.1, 0.2] }],
		}), { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const pgClientFactory = vi.fn(() => client)
		const pgSettings: Settings = {
			...settings,
			memoryStore: {
				pgvector: {
					...settings.memoryStore?.pgvector,
					embeddingBaseUrl: "http://127.0.0.1:8091/v1",
					embeddingApiKey: "local",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new PgvectorMemoryStore(pgSettings, pgClientFactory as ConstructorParameters<typeof PgvectorMemoryStore>[1])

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

	it("queries pgvector directly so cosine distance becomes normalized similarity", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({
			data: [{ embedding: [0.1, 0.2] }],
		}), { status: 200 }))
		vi.stubGlobal("fetch", fetchMock)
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
				pgvector: {
					...settings.memoryStore?.pgvector,
					embeddingBaseUrl: "http://127.0.0.1:8091/v1",
					embeddingApiKey: "local",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new PgvectorMemoryStore(pgSettings, pgClientFactory as ConstructorParameters<typeof PgvectorMemoryStore>[1])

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
				pgvector: {
					...settings.memoryStore?.pgvector,
					embeddingBaseUrl: "http://127.0.0.1:8091/v1",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new PgvectorMemoryStore(pgSettings, (() => client) as ConstructorParameters<typeof PgvectorMemoryStore>[1])

		const promise = store.searchSimilar("fact", { timeoutMs: 50 })
		const assertion = expect(promise).rejects.toThrow("Embedding request timed out after 50ms")
		await vi.advanceTimersByTimeAsync(50)

		await assertion
		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(init.signal).toBeInstanceOf(AbortSignal)
		expect(client.connect).not.toHaveBeenCalled()
		expect(client.end).not.toHaveBeenCalled()
	})

	it("reinforces pgvector memories through the direct pgvector store", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-05-07T12:00:00.000Z"))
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
		const store = new PgvectorMemoryStore(settings, (() => client) as ConstructorParameters<typeof PgvectorMemoryStore>[1])

		await store.reinforce("mem-1", 0.2)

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

	it("lists pgvector memories directly with scoped clients", async () => {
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
		const store = new PgvectorMemoryStore(settings, (() => client) as ConstructorParameters<typeof PgvectorMemoryStore>[1])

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
			source: "pgvector",
		})
		expect(client.query).toHaveBeenCalledTimes(2)
		const [listSql, listParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(listSql)).toContain("LIMIT $3 OFFSET $4")
		expect(listParams).toEqual(["user-1", "semantic", 5, 10])
		expect(client.end).toHaveBeenCalled()
	})

	it("uses safe defaults for non-finite list pagination", async () => {
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn()
				.mockResolvedValueOnce({ rows: [] })
				.mockResolvedValueOnce({ rows: [{ count: "0" }] }),
			end: vi.fn(async () => undefined),
		}
		const store = new PgvectorMemoryStore(settings, (() => client) as ConstructorParameters<typeof PgvectorMemoryStore>[1])

		await store.list({ limit: Number.NaN, offset: Number.NaN } as Parameters<typeof store.list>[0])

		const [, listParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(listParams).toEqual(["user-1", 25, 0])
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
		const store = new PgvectorMemoryStore(settings, (() => client) as ConstructorParameters<typeof PgvectorMemoryStore>[1])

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
			source: "pgvector",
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
				pgvector: {
					...settings.memoryStore?.pgvector,
					embeddingDims: 3,
				},
			},
		}
		const store = new PgvectorMemoryStore(pgSettings, pgClientFactory as ConstructorParameters<typeof PgvectorMemoryStore>[1])

		const projection = await store.projection()

		expect(projection).toMatchObject({
			source: "pgvector",
			method: "pca",
			dimensions: 3,
			cacheKey: "pgvector:postgresql://assistant@127.0.0.1:5432/assistant_memories:assistant_memories:user-1:3:2026-05-01T00:00:00.000Z::3:3:21:mem-3",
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

})
