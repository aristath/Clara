import { afterEach, describe, expect, it, vi } from "vitest"
import { Mem0MemoryStore, type Mem0Client } from "./mem0"
import type { Settings } from "$lib/types/settings"
import type { MemoryItem } from "mem0ai/oss"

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
			infer: false,
			disableHistory: true,
		},
	},
}

function mockMem0Client(overrides: Partial<Mem0Client> = {}): Mem0Client {
	return {
		add: vi.fn(async () => ({ results: [{ id: "mem-1", memory: "Durable fact." }] })),
		get: vi.fn(async () => null),
		search: vi.fn(async () => ({ results: [] })),
		update: vi.fn(async () => ({ message: "updated" })),
		delete: vi.fn(async () => ({ message: "deleted" })),
		...overrides,
	}
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe("Mem0MemoryStore", () => {
	it("stores curated content through Mem0 without writing directly to pgvector", async () => {
		const client = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(async () => undefined) }
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const mem0Factory = vi.fn(() => client)
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			mem0Factory,
		)

		const result = await store.store({
			content: " Durable fact. ",
			tags: ["semantic"],
			metadata: {
				source: "test",
				tags: ["durable"],
				provenance: {
					source: "external",
					sourceUrl: " https://example.com/fact ",
					confidence: 0.9,
					extra: "ignored",
				},
			},
		})

		expect(result).toEqual({ id: "mem-1", content: "Durable fact.", user_id: "user-1" })
		expect(client.add).toHaveBeenCalledWith("Durable fact.", {
			userId: "user-1",
			infer: false,
			metadata: {
				source: "test",
				tags: ["durable", "semantic"],
				provenance: {
					source: "external",
					sourceUrl: "https://example.com/fact",
					confidence: 0.9,
				},
			},
		})
		expect(mem0Factory).toHaveBeenCalledWith(expect.objectContaining({
			disableHistory: true,
			embedder: expect.objectContaining({
				provider: "openai",
				config: expect.objectContaining({
					model: "ibm-granite/granite-embedding-311m-multilingual-r2",
					embeddingDims: 768,
				}),
			}),
			vectorStore: expect.objectContaining({
				provider: "pgvector",
				config: expect.objectContaining({
						collectionName: "clara_memories",
					embeddingModelDims: 768,
				}),
			}),
		}))
		expect(pgClient.connect).not.toHaveBeenCalled()
		// The Mem0 client is kept alive across operations (see `withMem0`);
		// it is closed only on error or via `dispose()`.
		expect(client.vectorStore.close).not.toHaveBeenCalled()
	})

	it("disposes the Mem0 client when dispose() is called", async () => {
		const client = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(async () => undefined) }
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			vi.fn(() => client),
		)
		await store.store({ content: "Durable fact." })
		await store.dispose()
		expect(client.vectorStore.close).toHaveBeenCalledTimes(1)
		// Dispose is idempotent.
		await store.dispose()
		expect(client.vectorStore.close).toHaveBeenCalledTimes(1)
	})

	it("closes and clears the Mem0 client when an operation throws", async () => {
		const client = mockMem0Client({
			add: vi.fn(async () => { throw new Error("mem0 boom") }),
		}) as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(async () => undefined) }
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const factory = vi.fn(() => client)
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			factory,
		)
		await expect(store.store({ content: "boom" })).rejects.toThrow(/mem0 boom/)
		expect(client.vectorStore.close).toHaveBeenCalledTimes(1)
		// Next call should rebuild the client from the factory.
		const client2 = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client2.vectorStore = { close: vi.fn(async () => undefined) }
		factory.mockReturnValueOnce(client2)
		await store.store({ content: "Durable fact." })
		expect(factory).toHaveBeenCalledTimes(2)
	})

	it("constructs the Mem0 client exactly once across many successful operations", async () => {
		const client = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(async () => undefined) }
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const factory = vi.fn(() => client)
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			factory,
		)
		await store.store({ content: "Fact one." })
		await store.store({ content: "Fact two." })
		await store.search("query", { limit: 3 })
		await store.search("another query", { limit: 3 })
		await store.get("mem-1")
		expect(factory).toHaveBeenCalledTimes(1)
		expect(client.vectorStore.close).not.toHaveBeenCalled()
	})

	it("does not construct a Mem0 client for inspector-only operations", async () => {
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const factory = vi.fn(() => mockMem0Client())
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			factory,
		)
		// stats / list-without-query / reinforce go through Mem0PgvectorInspector
		// (raw pg queries), not through the Mem0 client. They must not trigger
		// Mem0 client construction. searchSimilar is excluded because it
		// embeds the query via the embedding service (separate concern).
		await store.stats()
		await store.list({})
		await store.reinforce("mem-1", 0.1)
		expect(factory).not.toHaveBeenCalled()
	})

	it("rebuilds the Mem0 client cleanly after dispose() and continues operating", async () => {
		const client1 = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client1.vectorStore = { close: vi.fn(async () => undefined) }
		const client2 = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client2.vectorStore = { close: vi.fn(async () => undefined) }
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const factory = vi.fn().mockReturnValueOnce(client1).mockReturnValueOnce(client2)
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			factory as ConstructorParameters<typeof Mem0MemoryStore>[2],
		)
		await store.store({ content: "First." })
		await store.dispose()
		await store.store({ content: "Second." })
		expect(factory).toHaveBeenCalledTimes(2)
		expect(client1.vectorStore.close).toHaveBeenCalledTimes(1)
		expect(client2.vectorStore.close).not.toHaveBeenCalled()
	})

	it("rebuilds the Mem0 client on every consecutive error", async () => {
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const makeFailClient = () => {
			const c = mockMem0Client({
				add: vi.fn(async () => { throw new Error("transient") }),
			}) as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
			c.vectorStore = { close: vi.fn(async () => undefined) }
			return c
		}
		const c1 = makeFailClient()
		const c2 = makeFailClient()
		const c3 = makeFailClient()
		const factory = vi.fn()
			.mockReturnValueOnce(c1)
			.mockReturnValueOnce(c2)
			.mockReturnValueOnce(c3)
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			factory as ConstructorParameters<typeof Mem0MemoryStore>[2],
		)
		await expect(store.store({ content: "a" })).rejects.toThrow(/transient/)
		await expect(store.store({ content: "b" })).rejects.toThrow(/transient/)
		await expect(store.store({ content: "c" })).rejects.toThrow(/transient/)
		expect(factory).toHaveBeenCalledTimes(3)
		expect(c1.vectorStore.close).toHaveBeenCalledTimes(1)
		expect(c2.vectorStore.close).toHaveBeenCalledTimes(1)
		expect(c3.vectorStore.close).toHaveBeenCalledTimes(1)
	})

	it("recovers when an error is followed by a success (no further rebuild)", async () => {
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const c1 = mockMem0Client({
			add: vi.fn(async () => { throw new Error("transient") }),
		}) as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		c1.vectorStore = { close: vi.fn(async () => undefined) }
		const c2 = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		c2.vectorStore = { close: vi.fn(async () => undefined) }
		const factory = vi.fn().mockReturnValueOnce(c1).mockReturnValueOnce(c2)
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			factory as ConstructorParameters<typeof Mem0MemoryStore>[2],
		)
		await expect(store.store({ content: "fails" })).rejects.toThrow(/transient/)
		await store.store({ content: "ok-1" })
		await store.store({ content: "ok-2" })
		await store.store({ content: "ok-3" })
		// After the error rebuilt to c2, c2 stays alive across the three successes.
		expect(factory).toHaveBeenCalledTimes(2)
		expect(c1.vectorStore.close).toHaveBeenCalledTimes(1)
		expect(c2.vectorStore.close).not.toHaveBeenCalled()
	})

	it("dispose() on a store that never made a Mem0 call is a safe no-op", async () => {
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const factory = vi.fn(() => mockMem0Client())
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			factory,
		)
		await expect(store.dispose()).resolves.toBeUndefined()
		expect(factory).not.toHaveBeenCalled()
	})

	it("propagates close failures during dispose() without crashing", async () => {
		const client = mockMem0Client() as Mem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(async () => { throw new Error("close failed") }) }
		const pgClient = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({ rows: [] })),
			end: vi.fn(async () => undefined),
		}
		const store = new Mem0MemoryStore(
			settings,
			(() => pgClient) as ConstructorParameters<typeof Mem0MemoryStore>[1],
			vi.fn(() => client),
		)
		await store.store({ content: "Fact." })
		// Even if vectorStore.close throws, dispose() should swallow the error
		// (idempotent cleanup) and leave the store in a re-usable state.
		await expect(store.dispose()).resolves.toBeUndefined()
		await expect(store.dispose()).resolves.toBeUndefined()
	})

	it("searches memories through Mem0 and keeps Mem0 scores as relevance only", async () => {
		const client = mockMem0Client({
			search: vi.fn(async () => ({
				results: [{
					id: "mem-1",
					memory: "Durable fact.",
					score: 0.42,
					createdAt: "2026-05-01T00:00:00.000Z",
					metadata: {
						primary_sector: "semantic",
						tags: ["fact"],
					},
				}],
			})),
		})
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		const matches = await store.search("fact", {
			limit: 3,
			sector: "semantic",
			filters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				theme: "airframes",
			},
		})

		expect(client.search).toHaveBeenCalledWith("fact", {
			topK: 3,
			filters: {
				user_id: "user-1",
				primary_sector: "semantic",
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				theme: "airframes",
			},
		})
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
			relevance: 0.42,
			similarity: null,
		}])
	})

	it("gets memories through Mem0 without leaking backend scope fields as metadata", async () => {
		const client = mockMem0Client({
			get: vi.fn(async () => ({
				id: "mem-1",
				memory: "Durable fact.",
				createdAt: "2026-05-01T00:00:00.000Z",
				user_id: "user-1",
				metadata: {
					user_id: "user-1",
					source: "test",
					primary_sector: "semantic",
				},
			} as MemoryItem & { user_id: string })),
		})
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		await expect(store.get("mem-1")).resolves.toEqual({
			id: "mem-1",
			content: "Durable fact.",
			primary_sector: "semantic",
			tags: null,
			metadata: {
				source: "test",
				primary_sector: "semantic",
			},
			created_at: Date.parse("2026-05-01T00:00:00.000Z"),
			updated_at: null,
			last_seen_at: null,
			salience: null,
			decay_lambda: null,
			version: null,
		})
	})

	it("updates memories through Mem0 after checking the current user owns them", async () => {
		const get = vi.fn()
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Old fact.",
				createdAt: "2026-05-01T00:00:00.000Z",
				user_id: "user-1",
			} as MemoryItem & { user_id: string })
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Updated fact.",
				createdAt: "2026-05-01T00:00:00.000Z",
				updatedAt: "2026-05-02T00:00:00.000Z",
				user_id: "user-1",
			} as MemoryItem & { user_id: string })
		const client = mockMem0Client({ get })
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		await expect(store.update("mem-1", { content: " Updated fact. " })).resolves.toMatchObject({
			id: "mem-1",
			content: "Updated fact.",
			updated_at: Date.parse("2026-05-02T00:00:00.000Z"),
		})
		expect(client.update).toHaveBeenCalledWith("mem-1", "Updated fact.")
	})

	it("preserves metadata when the OSS internal update path is available", async () => {
		const get = vi.fn()
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Old fact.",
				user_id: "user-1",
				metadata: {
					user_id: "user-1",
					memory_scope: "working",
					event_at_local: "2026-05-13 09:00:00",
				},
			} as MemoryItem & { user_id: string })
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Updated fact.",
				user_id: "user-1",
				metadata: {
					memory_scope: "working",
					event_at_local: "2026-05-13 09:00:00",
				},
			} as MemoryItem & { user_id: string })
		const updateMemory = vi.fn(async () => "mem-1")
		const client = {
			...mockMem0Client({ get }),
			updateMemory,
		}
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		await store.update("mem-1", { content: "Updated fact." })

		expect(updateMemory).toHaveBeenCalledWith("mem-1", "Updated fact.", {}, {
			memory_scope: "working",
			event_at_local: "2026-05-13 09:00:00",
		})
		expect(client.update).not.toHaveBeenCalled()
	})

	it("checks Mem0 pgvector storage for normalized semantic similarity", async () => {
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
		const mem0Settings: Settings = {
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
		const store = new Mem0MemoryStore(mem0Settings, pgClientFactory as ConstructorParameters<typeof Mem0MemoryStore>[1])

		const matches = await store.searchSimilar("fact", {
			limit: 3,
			minSimilarity: 0.9,
			sector: "semantic",
			filters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				source_task: "analyze-universe",
				tags: ["EXAMPLE.US", "thesis"],
			},
		})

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
				database: "clara_memories",
				user: "clara",
			host: "127.0.0.1",
			port: 5432,
		}))
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain('FROM "clara_memories"')
		expect(String(sql)).toContain("payload->>'user_id' = $2")
		expect(String(sql)).toContain("payload->>'primary_sector' = $3")
		expect(String(sql)).toContain("payload->>'domain' = $4")
		expect(String(sql)).toContain("payload->>'symbol' = $5")
		expect(String(sql)).toContain("payload->>'kind' = $6")
		expect(String(sql)).toContain("payload->>'source_task' = $7")
		expect(String(sql)).toContain("payload->'tags' ? $8")
		expect(String(sql)).toContain("payload->'tags' ? $9")
		expect(String(sql)).toContain("1 - (vector <=> $1::vector) >= $10")
		expect(params).toEqual(["[0.1,0.2]", "user-1", "semantic", "securities", "EXAMPLE.US", "thesis", "analyze-universe", "EXAMPLE.US", "thesis", 0.9, 3])
		expect(client.end).toHaveBeenCalled()
	})

	it("times out semantic duplicate embedding requests using the search timeout", async () => {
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
		const mem0Settings: Settings = {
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
		const store = new Mem0MemoryStore(mem0Settings, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[1])

		const promise = store.searchSimilar("fact", { timeoutMs: 50 })
		const assertion = expect(promise).rejects.toThrow("Embedding request timed out after 50ms")
		await vi.advanceTimersByTimeAsync(50)

		await assertion
		const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		expect(init.signal).toBeInstanceOf(AbortSignal)
		expect(client.connect).not.toHaveBeenCalled()
		expect(client.end).not.toHaveBeenCalled()
	})

	it("reinforces duplicate memories with an atomic UPDATE in Mem0 pgvector storage", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-05-07T12:00:00.000Z"))
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn().mockResolvedValueOnce({ rows: [] }),
			end: vi.fn(async () => undefined),
		}
		const store = new Mem0MemoryStore(settings, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[1])

		await store.reinforce("mem-1", 0.2)

		expect(client.query).toHaveBeenCalledTimes(1)
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain("UPDATE \"clara_memories\"")
		expect(String(sql)).toContain("jsonb_set")
		expect(String(sql)).toContain("'{salience}'")
		expect(String(sql)).toContain("'{last_seen_at}'")
		expect(String(sql)).toContain("'{updatedAt}'")
		expect(String(sql)).toContain("LEAST(1.0")
		expect(String(sql)).toContain("GREATEST(0.0")
		expect(params).toEqual(["mem-1", "user-1", 0.2, "2026-05-07T12:00:00.000Z"])
		expect(client.end).toHaveBeenCalled()
	})

	it("lists Mem0 memories from the pgvector store with scoped clients", async () => {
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
		const store = new Mem0MemoryStore(settings, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[1])

		const result = await store.list({
			limit: 5,
			offset: 10,
			sector: "semantic",
			filters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				source_task: "analyze-universe",
				tags: ["EXAMPLE.US"],
			},
		})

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
		expect(client.query).toHaveBeenCalledTimes(2)
		const [listSql, listParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(listSql)).toContain("payload->>'domain' = $3")
		expect(String(listSql)).toContain("payload->>'symbol' = $4")
		expect(String(listSql)).toContain("payload->>'kind' = $5")
		expect(String(listSql)).toContain("payload->>'source_task' = $6")
		expect(String(listSql)).toContain("payload->'tags' ? $7")
		expect(String(listSql)).toContain("LIMIT $8 OFFSET $9")
		expect(listParams).toEqual(["user-1", "semantic", "securities", "EXAMPLE.US", "thesis", "analyze-universe", "EXAMPLE.US", 5, 10])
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
		const store = new Mem0MemoryStore(settings, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[1])

		await store.list({ limit: Number.NaN, offset: Number.NaN } as Parameters<typeof store.list>[0])

		const [, listParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(listParams).toEqual(["user-1", 25, 0])
	})

	it("queries Mem0 memory IDs directly from pgvector JSONB fields", async () => {
		const client = {
			connect: vi.fn(async () => undefined),
			query: vi.fn(async () => ({
				rows: [
					{ id: "00000000-0000-4000-8000-000000000001" },
					{ id: "00000000-0000-4000-8000-000000000002" },
				],
			})),
			end: vi.fn(async () => undefined),
		}
		const store = new Mem0MemoryStore(settings, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[1])

		const ids = await store.queryIds({
			text: "Example Company",
			tagsAll: ["EXAMPLE.US"],
			tagsNone: ["stale"],
			where: [{ field: "kind", op: "eq", value: "research-summary" }],
			dateField: "as_of",
			dateFrom: "2026-05-01",
			sort: [{ field: "as_of", direction: "desc" }, { field: "updatedAt", direction: "desc" }],
			limit: 500,
			offset: 100,
		})

		expect(ids).toEqual([
			"00000000-0000-4000-8000-000000000001",
			"00000000-0000-4000-8000-000000000002",
		])
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain("SELECT id::text AS id")
		expect(String(sql)).toContain("payload->>'user_id' = $1")
		expect(String(sql)).toContain("payload->>'data' ILIKE $2")
		expect(String(sql)).toContain("payload->>'textLemmatized' ILIKE $3")
		expect(String(sql)).toContain("COALESCE(payload->'tags' ? $4, false)")
		expect(String(sql)).toContain("NOT COALESCE(payload->'tags' ?| $5::text[], false)")
		expect(String(sql)).toContain("payload->>'kind' = $6")
		expect(String(sql)).toContain("payload->>'as_of' >= $7")
		expect(String(sql)).toContain("ORDER BY COALESCE(payload->>'as_of', '') DESC, COALESCE(payload->>'updatedAt', '') DESC, id::text ASC")
		expect(String(sql)).toContain("LIMIT $8")
		expect(String(sql)).toContain("OFFSET $9")
		expect(params).toEqual([
			"user-1",
			"%Example Company%",
			"%Example Company%",
			"EXAMPLE.US",
			["stale"],
			"research-summary",
			"2026-05-01",
			500,
			100,
		])
		expect(client.end).toHaveBeenCalled()
	})

	it("reads Mem0 pgvector stats with scoped clients", async () => {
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
		const store = new Mem0MemoryStore(settings, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[1])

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
		expect(String(sql)).toContain('FROM "clara_memories"')
		expect(String(sql)).toContain("payload->>'user_id' = $1")
		expect(params[0]).toBe("user-1")
		const [sectorSql, sectorParams] = client.query.mock.calls[1] as unknown as [string, unknown[]]
		expect(String(sectorSql)).toContain("GROUP BY sector")
		expect(sectorParams).toEqual(["user-1"])
		expect(client.end).toHaveBeenCalled()
	})

	it("projects Mem0 memories for the visual map", async () => {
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
		const mem0Settings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingDims: 3,
				},
			},
		}
		const store = new Mem0MemoryStore(mem0Settings, pgClientFactory as ConstructorParameters<typeof Mem0MemoryStore>[1])

		const projection = await store.projection()

		expect(projection).toMatchObject({
			source: "mem0",
			method: "pca",
			dimensions: 3,
				cacheKey: "mem0:postgresql://clara@127.0.0.1:5432/clara_memories:clara_memories:user-1:3:2026-05-01T00:00:00.000Z::3:3:21:mem-3",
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
		expect(String(stampSql)).toContain('FROM "clara_memories"')
		expect(String(stampSql)).toContain("payload->>'user_id' = $1")
		expect(stampParams).toEqual(["user-1"])
		expect(String(rowsSql)).toContain("vector::text AS vector")
		expect(String(rowsSql)).toContain("LIMIT $2")
		expect(rowsParams).toEqual(["user-1", 2000])
		expect(client.end).toHaveBeenCalled()
	})
})
