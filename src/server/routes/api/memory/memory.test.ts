import { beforeEach, describe, expect, it, vi } from "vitest"

const loadSettingsMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ model: "test", memoryEngine: "legacy" })))
const memoryStoreMock = vi.hoisted(() => ({
	backend: "test-memory",
	list: vi.fn(),
	store: vi.fn(),
	update: vi.fn(),
	get: vi.fn(),
	reinforce: vi.fn(),
	delete: vi.fn(),
	stats: vi.fn(),
	diagnostics: vi.fn(),
}))
const createMemoryStoreMock = vi.hoisted(() => vi.fn((): unknown => memoryStoreMock))
const dedupStoreMemoryRecordMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/core/settings", () => ({ loadSettings: loadSettingsMock }))
vi.mock("$lib/server/memory/factory", () => ({
	createMemoryStore: createMemoryStoreMock,
}))
vi.mock("$lib/server/memory/dedup", () => ({
	dedupStoreMemoryRecord: dedupStoreMemoryRecordMock,
}))

function postRequest(body: unknown) {
	return new Request("http://test", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

describe("Memory API routes", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		loadSettingsMock.mockResolvedValue({ model: "test", memoryEngine: "legacy" })
		createMemoryStoreMock.mockReturnValue(memoryStoreMock)
		memoryStoreMock.list.mockResolvedValue({ items: [], total: 0, source: "test" })
		memoryStoreMock.store.mockResolvedValue({ id: "stored-id" })
		memoryStoreMock.update.mockResolvedValue({ id: "memory-id", content: "updated memory" })
		memoryStoreMock.get.mockResolvedValue({ id: "memory-id", content: "stored memory" })
		memoryStoreMock.reinforce.mockResolvedValue(undefined)
		memoryStoreMock.delete.mockResolvedValue(undefined)
		memoryStoreMock.stats.mockResolvedValue({
			totalMemories: 1,
			recentMemories: 0,
			avgSalience: "0.000",
			decayStats: {
				total: 1,
				avgLambda: "0.000",
				minSalience: "0.000",
				maxSalience: "0.000",
			},
			source: "test",
		})
		memoryStoreMock.diagnostics.mockReturnValue({
			backend: "test-memory",
			baseUrl: "memory://test",
		})
		dedupStoreMemoryRecordMock.mockResolvedValue({
			action: "stored",
			status: "stored",
			query: "EXAMPLE.US thesis durable claim",
			candidateCount: 0,
			reason: "No high-confidence duplicate found.",
			candidates: [],
		})
	})

	it("lists memories through the configured memory store", async () => {
		const route = await import("./memories/route")

		const response = await route.GET({
			url: new URL(
				"http://test?q=example-company&domain=securities&symbol=EXAMPLE.US&kind=thesis&theme=airframes&source_task=analyze-universe&tag=EXAMPLE.US&tag=thesis,research&limit=10&offset=5",
			),
		} as unknown as Parameters<typeof route.GET>[0])

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ items: [], total: 0, source: "test" })
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(memoryStoreMock.list).toHaveBeenCalledWith({
			query: "example-company",
			filters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "thesis",
				theme: "airframes",
				source_task: "analyze-universe",
				tags: ["EXAMPLE.US", "thesis", "research"],
			},
			limit: 10,
			offset: 5,
		})
	})

	it("stores memories through the app API", async () => {
		memoryStoreMock.store.mockResolvedValueOnce({ id: "stored-id" })
		const route = await import("./memories/route")

		const response = await route.POST({
			request: postRequest({ memory: "2026-05-01 | EXAMPLE.US | thesis | durable claim" }),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({ id: "stored-id" })
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(memoryStoreMock.store).toHaveBeenCalledWith({
			content: "2026-05-01 | EXAMPLE.US | thesis | durable claim",
			tags: undefined,
			metadata: undefined,
		})
	})

	it("accepts optional titles, open taxonomies on create and edit", async () => {
		const create = await import("./memories/route")
		const edit = await import("./memories/[id]/route")
		const taxonomies = {
			memory_type: [{ type: "text", text: "household" }],
			event_time: [{ type: "time", time: { date: "2008" } }],
		}
		await create.POST({
			request: postRequest({
				content: "A standalone memory.",
				title: "A title",
				taxonomies,
			}),
		} as Parameters<typeof create.POST>[0])
		expect(memoryStoreMock.store).toHaveBeenCalledWith({
			content: "A standalone memory.",
			tags: undefined,
			metadata: undefined,
			title: "A title",
			taxonomies,
		})
		await edit.PATCH({
			params: { id: "memory-id" },
			request: postRequest({
				expectedHash: "opened-version",
				title: "A corrected title",
				taxonomies: {},
			}),
		} as unknown as Parameters<typeof edit.PATCH>[0])
		expect(memoryStoreMock.update).toHaveBeenCalledWith("memory-id", {
			expectedHash: "opened-version",
			title: "A corrected title",
			taxonomies: {},
		})
	})

	it.each([{ title: 5 }, { taxonomies: { event_time: "2008" } }])(
		"rejects malformed memory detail fields %j",
		async (fields) => {
			const create = await import("./memories/route")
			await expect(
				create.POST({ request: postRequest({ content: "A memory.", ...fields }) } as Parameters<
					typeof create.POST
				>[0]),
			).rejects.toMatchObject({ status: 400 })
			expect(memoryStoreMock.store).not.toHaveBeenCalled()
		},
	)

	it("passes memory tags and metadata through the app API", async () => {
		memoryStoreMock.store.mockResolvedValueOnce({ id: "stored-id" })
		const route = await import("./memories/route")

		const response = await route.POST({
			request: postRequest({
				memory: "Samsung faces opposing structural forces.",
				tags: ["securities", "SMSN.EU", "thesis"],
				metadata: {
					domain: "securities",
					symbol: "SMSN.EU",
					kind: "thesis",
				},
			}),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(201)
		expect(memoryStoreMock.store).toHaveBeenCalledWith({
			content: "Samsung faces opposing structural forces.",
			tags: ["securities", "SMSN.EU", "thesis"],
			metadata: {
				domain: "securities",
				symbol: "SMSN.EU",
				kind: "thesis",
			},
		})
	})

	it("rejects non-string memory content instead of stringifying it", async () => {
		const route = await import("./memories/route")

		await expect(
			route.POST({
				request: postRequest({ memory: { bad: true } }),
			} as unknown as Parameters<typeof route.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(memoryStoreMock.store).not.toHaveBeenCalled()
	})

	it("rejects non-string memory tags instead of stringifying them", async () => {
		const route = await import("./memories/route")

		await expect(
			route.POST({
				request: postRequest({ memory: "durable fact", tags: ["ok", 42] }),
			} as unknown as Parameters<typeof route.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(memoryStoreMock.store).not.toHaveBeenCalled()
	})

	it("rejects invalid memory list limits before querying the store", async () => {
		const route = await import("./memories/route")

		await expect(
			route.GET({
				url: new URL("http://test?limit=not-a-number"),
			} as unknown as Parameters<typeof route.GET>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(memoryStoreMock.list).not.toHaveBeenCalled()
	})

	it("does not allow request bodies to override the configured memory user", async () => {
		const route = await import("./memories/route")

		await route.POST({
			request: postRequest({
				memory: "2026-05-01 | EXAMPLE.US | thesis | durable claim",
				user_id: "other-user",
			}),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(memoryStoreMock.store).toHaveBeenCalledWith({
			content: "2026-05-01 | EXAMPLE.US | thesis | durable claim",
			tags: undefined,
			metadata: undefined,
		})
	})

	it("deduplicates and stores memories through the fast route", async () => {
		const route = await import("./dedup-store/route")

		const response = await route.POST({
			request: postRequest({ memory: "2026-05-01 | EXAMPLE.US | thesis | durable claim" }),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject({ action: "stored", status: "stored" })
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(dedupStoreMemoryRecordMock).toHaveBeenCalledWith(
			memoryStoreMock,
			"2026-05-01 | EXAMPLE.US | thesis | durable claim",
			{
				tags: undefined,
				metadata: undefined,
				dedupFilters: undefined,
				limit: undefined,
				boost: undefined,
			},
		)
	})

	it("passes explicit dedup filters through the fast route", async () => {
		const route = await import("./dedup-store/route")

		const response = await route.POST({
			request: postRequest({
				memory: "Samsung synthesized research summary.",
				tags: ["securities", "SMSN.EU", "research-summary"],
				metadata: {
					domain: "securities",
					symbol: "SMSN.EU",
					kind: "research-summary",
				},
				dedupFilters: {
					domain: "securities",
					symbol: "SMSN.EU",
					kind: "research-summary",
					source_task: "analyze-universe",
				},
			}),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(200)
		expect(dedupStoreMemoryRecordMock).toHaveBeenCalledWith(
			memoryStoreMock,
			"Samsung synthesized research summary.",
			{
				tags: ["securities", "SMSN.EU", "research-summary"],
				metadata: {
					domain: "securities",
					symbol: "SMSN.EU",
					kind: "research-summary",
				},
				dedupFilters: {
					domain: "securities",
					symbol: "SMSN.EU",
					kind: "research-summary",
					source_task: "analyze-universe",
				},
				limit: undefined,
				boost: undefined,
			},
		)
	})

	it("rejects non-numeric dedup options instead of silently ignoring them", async () => {
		const route = await import("./dedup-store/route")

		await expect(
			route.POST({
				request: postRequest({ memory: "durable fact", boost: "0.1" }),
			} as unknown as Parameters<typeof route.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(dedupStoreMemoryRecordMock).not.toHaveBeenCalled()
	})

	it("returns a retryable error when deduplication search fails", async () => {
		dedupStoreMemoryRecordMock.mockResolvedValueOnce({
			action: "skipped",
			status: "search_failed",
			query: "2026-05-01 | EXAMPLE.US | thesis | durable claim",
			candidateCount: 0,
			reason: "Memory duplicate search failed; skipped store so this can be retried later.",
			error: "embedding service offline",
			candidates: [],
		})
		const route = await import("./dedup-store/route")

		const response = await route.POST({
			request: postRequest({ memory: "2026-05-01 | EXAMPLE.US | thesis | durable claim" }),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(503)
		expect(await response.json()).toMatchObject({
			action: "skipped",
			status: "search_failed",
			error: "embedding service offline",
		})
	})

	it("deduplicates against the configured memory user even when user_id is present", async () => {
		const route = await import("./dedup-store/route")

		await route.POST({
			request: postRequest({
				memory: "2026-05-01 | EXAMPLE.US | thesis | durable claim",
				user_id: "other-user",
			}),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(dedupStoreMemoryRecordMock).toHaveBeenCalledWith(
			memoryStoreMock,
			"2026-05-01 | EXAMPLE.US | thesis | durable claim",
			{
				tags: undefined,
				metadata: undefined,
				dedupFilters: undefined,
				limit: undefined,
				boost: undefined,
			},
		)
	})

	it("gets a single memory through the configured memory store", async () => {
		const route = await import("./memories/[id]/route")

		const response = await route.GET({
			params: { id: "memory-id" },
		} as unknown as Parameters<typeof route.GET>[0])

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ id: "memory-id", content: "stored memory" })
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(memoryStoreMock.get).toHaveBeenCalledWith("memory-id")
	})

	it("updates a memory through the configured memory store", async () => {
		const route = await import("./memories/[id]/route")

		const response = await route.PATCH({
			params: { id: "memory-id" },
			request: new Request("http://test/api/memory/memories/memory-id", {
				method: "PATCH",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					expectedHash: "opened-version",
					content: "Updated memory.",
					tags: [],
					metadata: { domain: "life" },
				}),
			}),
		} as unknown as Parameters<typeof route.PATCH>[0])

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ id: "memory-id", content: "updated memory" })
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(memoryStoreMock.update).toHaveBeenCalledWith("memory-id", {
			expectedHash: "opened-version",
			content: "Updated memory.",
			tags: [],
			metadata: { domain: "life" },
			replaceMetadata: true,
		})
	})

	it("rejects empty memory updates before querying the store", async () => {
		const route = await import("./memories/[id]/route")

		await expect(
			route.PATCH({
				params: { id: "memory-id" },
				request: new Request("http://test/api/memory/memories/memory-id", {
					method: "PATCH",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({}),
				}),
			} as unknown as Parameters<typeof route.PATCH>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(memoryStoreMock.update).not.toHaveBeenCalled()
	})

	it("deletes a memory through the configured memory store", async () => {
		const route = await import("./memories/[id]/route")

		const response = await route.DELETE({
			params: { id: "memory-id" },
		} as unknown as Parameters<typeof route.DELETE>[0])

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ ok: true })
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(memoryStoreMock.delete).toHaveBeenCalledWith("memory-id")
	})

	it("reinforces a memory through the configured memory store", async () => {
		const route = await import("./memories/[id]/reinforce/route")

		const response = await route.POST({
			params: { id: "memory-id" },
			request: postRequest({ boost: 0.2 }),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ ok: true })
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(memoryStoreMock.reinforce).toHaveBeenCalledWith("memory-id", 0.2)
	})

	it("returns memory stats with store diagnostics", async () => {
		const route = await import("./stats/route")

		const response = await route.GET()

		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			totalMemories: 1,
			recentMemories: 0,
			avgSalience: "0.000",
			decayStats: {
				total: 1,
				avgLambda: "0.000",
				minSalience: "0.000",
				maxSalience: "0.000",
			},
			source: "test",
			backend: "test-memory",
			baseUrl: "memory://test",
		})
		expect(createMemoryStoreMock).toHaveBeenCalledWith({ model: "test", memoryEngine: "legacy" })
		expect(memoryStoreMock.stats).toHaveBeenCalledTimes(1)
		expect(memoryStoreMock.diagnostics).toHaveBeenCalledTimes(1)
	})
})
