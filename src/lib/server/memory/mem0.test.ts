import { afterEach, describe, expect, it, vi, type Mock } from "vitest"
import { Mem0MemoryStore, type Mem0Client } from "./mem0"
import type { Settings } from "$lib/types/settings"

// Method-shorthand signatures on Mem0Client trip `unbound-method` when a mock
// method is referenced (e.g. for assertions). Modelling the mock's methods as
// plain function-typed properties makes those references property accesses, not
// unbound method extractions, while staying assignable to Mem0Client.
type MockedMem0Client = Mem0Client & {
	add: Mock
	get: Mock
	search: Mock
	update: Mock
	delete: Mock
}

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

function mockMem0Client(overrides: Partial<Mem0Client> = {}): MockedMem0Client {
	return {
		add: vi.fn(() => Promise.resolve({ results: [{ id: "mem-1", memory: "Durable fact." }] })),
		get: vi.fn(() => Promise.resolve(null)),
		search: vi.fn(() => Promise.resolve({ results: [] })),
		update: vi.fn(() => Promise.resolve({ message: "updated" })),
		delete: vi.fn(() => Promise.resolve({ message: "deleted" })),
		...overrides,
	} as MockedMem0Client
}

afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
})

describe("Mem0MemoryStore", () => {
	it("stores curated content through Mem0 without writing directly to pgvector", async () => {
		const client = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const pgClient = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const mem0Factory = vi.fn(() => client)
		const store = new Mem0MemoryStore(settings, () => pgClient, mem0Factory)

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
		const embedderMatcher: unknown = expect.objectContaining({
			provider: "openai",
			config: expect.objectContaining({
				model: "ibm-granite/granite-embedding-311m-multilingual-r2",
				embeddingDims: 768,
			}) as unknown,
		})
		const vectorStoreMatcher: unknown = expect.objectContaining({
			provider: "pgvector",
			config: expect.objectContaining({
				collectionName: "clara_memories",
				embeddingModelDims: 768,
			}) as unknown,
		})
		const factoryConfigMatcher: unknown = expect.objectContaining({
			disableHistory: true,
			embedder: embedderMatcher,
			vectorStore: vectorStoreMatcher,
		})
		expect(mem0Factory).toHaveBeenCalledWith(factoryConfigMatcher)
		expect(pgClient.connect).not.toHaveBeenCalled()
		// The Mem0 client is kept alive across operations (see `withMem0`);
		// it is closed only on error or via `dispose()`.
		expect(client.vectorStore.close).not.toHaveBeenCalled()
	})

	it("disposes the Mem0 client when dispose() is called", async () => {
		const client = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const pgClient = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(
			settings,
			() => pgClient,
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
			add: vi.fn(() => Promise.reject(new Error("mem0 boom"))),
		}) as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const pgClient = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const factory = vi.fn(() => client)
		const store = new Mem0MemoryStore(settings, () => pgClient, factory)
		await expect(store.store({ content: "boom" })).rejects.toThrow(/mem0 boom/)
		expect(client.vectorStore.close).toHaveBeenCalledTimes(1)
		// Next call should rebuild the client from the factory.
		const client2 = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client2.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		factory.mockReturnValueOnce(client2)
		await store.store({ content: "Durable fact." })
		expect(factory).toHaveBeenCalledTimes(2)
	})

	it("constructs the Mem0 client exactly once across many successful operations", async () => {
		const client = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const pgClient = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const factory = vi.fn(() => client)
		const store = new Mem0MemoryStore(settings, () => pgClient, factory)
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
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const factory = vi.fn(() => mockMem0Client())
		const store = new Mem0MemoryStore(settings, () => pgClient, factory)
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
		const client1 = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client1.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const client2 = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client2.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const pgClient = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const factory = vi.fn().mockReturnValueOnce(client1).mockReturnValueOnce(client2)
		const store = new Mem0MemoryStore(
			settings,
			() => pgClient,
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
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const makeFailClient = () => {
			const c = mockMem0Client({
				add: vi.fn(() => Promise.reject(new Error("transient"))),
			}) as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
			c.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
			return c
		}
		const c1 = makeFailClient()
		const c2 = makeFailClient()
		const c3 = makeFailClient()
		const factory = vi.fn().mockReturnValueOnce(c1).mockReturnValueOnce(c2).mockReturnValueOnce(c3)
		const store = new Mem0MemoryStore(
			settings,
			() => pgClient,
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
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const c1 = mockMem0Client({
			add: vi.fn(() => Promise.reject(new Error("transient"))),
		}) as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		c1.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const c2 = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		c2.vectorStore = { close: vi.fn(() => Promise.resolve(undefined)) }
		const factory = vi.fn().mockReturnValueOnce(c1).mockReturnValueOnce(c2)
		const store = new Mem0MemoryStore(
			settings,
			() => pgClient,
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
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const factory = vi.fn(() => mockMem0Client())
		const store = new Mem0MemoryStore(settings, () => pgClient, factory)
		await expect(store.dispose()).resolves.toBeUndefined()
		expect(factory).not.toHaveBeenCalled()
	})

	it("propagates close failures during dispose() without crashing", async () => {
		const client = mockMem0Client() as MockedMem0Client & { vectorStore: { close: ReturnType<typeof vi.fn> } }
		client.vectorStore = {
			close: vi.fn(() => Promise.reject(new Error("close failed"))),
		}
		const pgClient = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(
			settings,
			() => pgClient,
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
			search: vi.fn(() =>
				Promise.resolve({
					results: [
						{
							id: "mem-1",
							memory: "Durable fact.",
							score: 0.42,
							createdAt: "2026-05-01T00:00:00.000Z",
							metadata: {
								primary_sector: "semantic",
								tags: ["fact"],
							},
						},
					],
				}),
			),
		})
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		const matches = await store.search("fact", {
			limit: 3,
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
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				theme: "airframes",
			},
		})
		expect(matches).toEqual([
			{
				id: "mem-1",
				content: "Durable fact.",
				tags: ["fact"],
				metadata: { tags: ["fact"] },
				created_at: Date.parse("2026-05-01T00:00:00.000Z"),
				updated_at: null,
				last_seen_at: null,
				salience: null,
				decay_lambda: null,
				version: null,
				relevance: 0.42,
				similarity: null,
			},
		])
	})

	it("gets memories through Mem0 without leaking backend scope fields as metadata", async () => {
		const client = mockMem0Client({
			get: vi.fn(() =>
				Promise.resolve({
					id: "mem-1",
					memory: "Durable fact.",
					createdAt: "2026-05-01T00:00:00.000Z",
					user_id: "user-1",
					metadata: {
						user_id: "user-1",
						source: "test",
						primary_sector: "semantic",
					},
				}),
			),
		})
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		await expect(store.get("mem-1")).resolves.toEqual({
			id: "mem-1",
			content: "Durable fact.",
			tags: null,
			metadata: {
				source: "test",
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
		const get = vi
			.fn()
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Old fact.",
				createdAt: "2026-05-01T00:00:00.000Z",
				user_id: "user-1",
			})
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Updated fact.",
				createdAt: "2026-05-01T00:00:00.000Z",
				updatedAt: "2026-05-02T00:00:00.000Z",
				user_id: "user-1",
			})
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
		const get = vi
			.fn()
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Old fact.",
				user_id: "user-1",
				metadata: {
					user_id: "user-1",
					kind: "preference",
					source: "chat",
				},
			})
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Updated fact.",
				user_id: "user-1",
				metadata: {
					kind: "preference",
					source: "chat",
				},
			})
		const updateMemory = vi.fn(() => Promise.resolve("mem-1"))
		const client = {
			...mockMem0Client({ get }),
			updateMemory,
		}
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		await store.update("mem-1", { content: "Updated fact." })

		expect(updateMemory).toHaveBeenCalledWith(
			"mem-1",
			"Updated fact.",
			{},
			{
				kind: "preference",
				source: "chat",
			},
		)
		expect(client.update).not.toHaveBeenCalled()
	})

	it("can replace metadata for direct memory editing", async () => {
		const get = vi
			.fn()
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Old fact.",
				user_id: "user-1",
				metadata: {
					user_id: "user-1",
					primary_sector: "unknown",
					domain: "space",
					tags: ["old"],
				},
			})
			.mockResolvedValueOnce({
				id: "mem-1",
				memory: "Updated fact.",
				user_id: "user-1",
				metadata: {
					domain: "life",
					tags: ["new"],
				},
			})
		const updateMemory = vi.fn(() => Promise.resolve("mem-1"))
		const client = {
			...mockMem0Client({ get }),
			updateMemory,
		}
		const store = new Mem0MemoryStore(settings, undefined, () => client)

		await store.update("mem-1", {
			content: "Updated fact.",
			tags: ["new"],
			metadata: { domain: "life" },
			replaceMetadata: true,
		})

		expect(updateMemory).toHaveBeenCalledWith(
			"mem-1",
			"Updated fact.",
			{},
			{
				domain: "life",
				tags: ["new"],
			},
		)
	})

	it("checks Mem0 pgvector storage for normalized semantic similarity", async () => {
		const fetchMock = vi.fn(
			() =>
				new Response(
					JSON.stringify({
						data: [{ embedding: [0.1, 0.2] }],
					}),
					{ status: 200 },
				),
		)
		vi.stubGlobal("fetch", fetchMock)
		const client = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() =>
				Promise.resolve({
					rows: [
						{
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
						},
					],
				}),
			),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const pgClientFactory = vi.fn(() => client)
		const mem0Settings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingBaseUrl: "http://127.0.0.1:18200/v1",
					embeddingApiKey: "local",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new Mem0MemoryStore(
			mem0Settings,
			pgClientFactory as ConstructorParameters<typeof Mem0MemoryStore>[1],
		)

		const matches = await store.searchSimilar("fact", {
			limit: 3,
			minSimilarity: 0.9,
			filters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				source_task: "analyze-universe",
				tags: ["EXAMPLE.US", "thesis"],
			},
		})

		expect(matches).toEqual([
			{
				id: "mem-1",
				content: "Durable fact.",
				tags: ["fact"],
				metadata: { tags: ["fact"] },
				created_at: Date.parse("2026-05-01T00:00:00.000Z"),
				updated_at: null,
				last_seen_at: null,
				salience: null,
				decay_lambda: null,
				version: null,
				relevance: 0.93,
				similarity: 0.93,
			},
		])
		expect(fetchMock).toHaveBeenCalledWith(
			"http://127.0.0.1:18200/v1/embeddings",
			expect.objectContaining({
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: "Bearer local",
				},
				body: JSON.stringify({ model: "test-embedding", input: "fact", dimensions: 2 }),
			}),
		)
		expect(pgClientFactory).toHaveBeenCalledWith(
			expect.objectContaining({
				database: "clara_memories",
				user: "clara",
				host: "127.0.0.1",
				port: 5432,
			}),
		)
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain('FROM "clara_memories"')
		expect(String(sql)).toContain("payload->>'user_id' = $2")
		expect(String(sql)).toContain("payload->>'domain' IN ($3)")
		expect(String(sql)).toContain("payload->>'symbol' IN ($4)")
		expect(String(sql)).toContain("payload->>'kind' IN ($5)")
		expect(String(sql)).toContain("payload->>'source_task' IN ($6)")
		expect(String(sql)).toContain("payload->'tags' ? $7")
		expect(String(sql)).toContain("payload->'tags' ? $8")
		expect(String(sql)).toContain("1 - (vector <=> $1::vector) >= $9")
		expect(params).toEqual([
			"[0.1,0.2]",
			"user-1",
			"securities",
			"EXAMPLE.US",
			"thesis",
			"analyze-universe",
			"EXAMPLE.US",
			"thesis",
			0.9,
			3,
		])
		expect(client.end).toHaveBeenCalled()
	})

	it("times out semantic duplicate embedding requests using the search timeout", async () => {
		vi.useFakeTimers()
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
		const client = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() => Promise.resolve({ rows: [] })),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const mem0Settings: Settings = {
			...settings,
			memoryStore: {
				mem0: {
					...settings.memoryStore?.mem0,
					embeddingBaseUrl: "http://127.0.0.1:18200/v1",
					embeddingModel: "test-embedding",
					embeddingDims: 2,
				},
			},
		}
		const store = new Mem0MemoryStore(mem0Settings, () => client)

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
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn().mockResolvedValueOnce({ rows: [] }),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(settings, () => client)

		await store.reinforce("mem-1", 0.2)

		expect(client.query).toHaveBeenCalledTimes(1)
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain('UPDATE "clara_memories"')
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
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi
				.fn()
				.mockResolvedValueOnce({
					rows: [
						{
							id: "mem-1",
							payload: {
								data: "Durable fact.",
								primary_sector: "semantic",
								tags: ["fact"],
								user_id: "user-1",
								createdAt: "2026-05-01T00:00:00.000Z",
							},
						},
					],
				})
				.mockResolvedValueOnce({ rows: [{ count: "1" }] }),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(settings, () => client)

		const result = await store.list({
			limit: 5,
			offset: 10,
			filters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				source_task: "analyze-universe",
				tags: ["EXAMPLE.US"],
			},
		})

		expect(result).toEqual({
			items: [
				{
					id: "mem-1",
					content: "Durable fact.",
					tags: ["fact"],
					metadata: { tags: ["fact"] },
					created_at: Date.parse("2026-05-01T00:00:00.000Z"),
					updated_at: null,
					last_seen_at: null,
					salience: null,
					decay_lambda: null,
					version: null,
				},
			],
			total: 1,
			source: "mem0",
		})
		expect(client.query).toHaveBeenCalledTimes(2)
		const [listSql, listParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(listSql)).toContain("payload->>'domain' IN ($2)")
		expect(String(listSql)).toContain("payload->>'symbol' IN ($3)")
		expect(String(listSql)).toContain("payload->>'kind' IN ($4)")
		expect(String(listSql)).toContain("payload->>'source_task' IN ($5)")
		expect(String(listSql)).toContain("payload->'tags' ? $6")
		expect(String(listSql)).toContain("LIMIT $7 OFFSET $8")
		expect(listParams).toEqual(["user-1", "securities", "EXAMPLE.US", "thesis", "analyze-universe", "EXAMPLE.US", 5, 10])
		expect(client.end).toHaveBeenCalled()
	})

	it("supports comma-list and negated (!) filter terms", async () => {
		const client = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi
				.fn()
				.mockResolvedValueOnce({ rows: [] })
				.mockResolvedValueOnce({ rows: [{ count: "0" }] }),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(settings, () => client)

		await store.list({ limit: 5, offset: 0, filters: { domain: "!securities, archaeology" } })

		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		// Positive term → IN; negated term → IS NULL OR NOT IN (so untagged memories still match).
		expect(String(sql)).toContain("payload->>'domain' IN ($2)")
		expect(String(sql)).toContain("(payload->>'domain' IS NULL OR payload->>'domain' NOT IN ($3))")
		expect(params).toEqual(["user-1", "archaeology", "securities", 5, 0])
	})

	it("uses safe defaults for non-finite list pagination", async () => {
		const client = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi
				.fn()
				.mockResolvedValueOnce({ rows: [] })
				.mockResolvedValueOnce({ rows: [{ count: "0" }] }),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(settings, () => client)

		await store.list({ limit: Number.NaN, offset: Number.NaN })

		const [, listParams] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(listParams).toEqual(["user-1", 25, 0])
	})

	it("queries Mem0 memory IDs directly from pgvector JSONB fields", async () => {
		const client = {
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn(() =>
				Promise.resolve({
					rows: [
						{ id: "00000000-0000-4000-8000-000000000001" },
						{ id: "00000000-0000-4000-8000-000000000002" },
					],
				}),
			),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(settings, (() => client) as ConstructorParameters<typeof Mem0MemoryStore>[1])

		const ids = await store.queryIds({
			text: "Example Company",
			tagsAll: ["EXAMPLE.US"],
			tagsNone: ["stale"],
			where: [{ field: "kind", op: "eq", value: "research-summary" }],
			dateField: "as_of",
			dateFrom: "2026-05-01",
			sort: [
				{ field: "as_of", direction: "desc" },
				{ field: "updatedAt", direction: "desc" },
			],
			limit: 500,
			offset: 100,
		})

		expect(ids).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"])
		const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]]
		expect(String(sql)).toContain("SELECT id::text AS id")
		expect(String(sql)).toContain("payload->>'user_id' = $1")
		expect(String(sql)).toContain("payload->>'data' ILIKE $2")
		expect(String(sql)).toContain("payload->>'textLemmatized' ILIKE $3")
		expect(String(sql)).toContain("COALESCE(payload->'tags' ? $4, false)")
		expect(String(sql)).toContain("NOT COALESCE(payload->'tags' ?| $5::text[], false)")
		expect(String(sql)).toContain("payload->>'kind' = $6")
		expect(String(sql)).toContain("payload->>'as_of' >= $7")
		expect(String(sql)).toContain(
			"ORDER BY COALESCE(payload->>'as_of', '') DESC, COALESCE(payload->>'updatedAt', '') DESC, id::text ASC",
		)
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
			connect: vi.fn(() => Promise.resolve(undefined)),
			query: vi.fn().mockResolvedValueOnce({
				rows: [
					{
						total: "42",
						recent: "7",
						salience_count: "2",
						avg_salience: "0.75",
						min_salience: "0.5",
						max_salience: "1",
						avg_lambda: "0.03",
					},
				],
			}),
			end: vi.fn(() => Promise.resolve(undefined)),
		}
		const store = new Mem0MemoryStore(settings, () => client)

		const stats = await store.stats()

		expect(stats).toEqual({
			totalMemories: 42,
			recentMemories: 7,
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
		expect(client.end).toHaveBeenCalled()
	})
})
