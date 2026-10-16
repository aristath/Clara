import { afterEach, describe, expect, it, vi } from "vitest"
import { dedupStoreMemoryRecord } from "../memory/dedup"
import { createMemoryStore } from "../memory/factory"
import type { MemoryRecord } from "../memory/store"
import { memoryTools } from "./memory"

const memoryStoreMock = vi.hoisted(() => ({
	list: vi.fn(
		(): Promise<{ items: MemoryRecord[]; total: number; source: string }> =>
			Promise.resolve({
				items: [],
				total: 0,
				source: "mem0",
			}),
	),
	searchSimilar: vi.fn(() => Promise.resolve([])),
	queryIds: vi.fn((): Promise<string[]> => Promise.resolve([])),
	store: vi.fn(() => Promise.resolve({ id: "mem-generic", content: "Stored durable memory" })),
	update: vi.fn((id: string, input: { content?: string; tags?: string[]; metadata?: Record<string, unknown> }) => ({
		id,
		content: input.content ?? "Updated memory",
		tags: input.tags,
		metadata: input.metadata,
	})),
	get: vi.fn(
		(_id: string): Promise<{ id: string; content: string; tags?: unknown; metadata?: unknown } | null> =>
			Promise.resolve(null),
	),
	delete: vi.fn(() => Promise.resolve(undefined)),
}))

vi.mock("../core/settings", () => ({
	loadSettings: vi.fn(() => Promise.resolve({ model: "test" })),
}))

vi.mock("../memory/factory", () => ({
	createMemoryStore: vi.fn(() => memoryStoreMock),
}))

vi.mock("../memory/dedup", () => ({
	dedupStoreMemoryRecord: vi.fn(() =>
		Promise.resolve({
			action: "stored",
			status: "stored",
			query: "durable memory",
			candidateCount: 0,
			stored: { id: "mem-generic" },
			reason: "No high-confidence duplicate found.",
			candidates: [],
		}),
	),
}))

function tool(name = "remember_memory") {
	const found = memoryTools.find((candidate) => candidate.name === name)
	if (!found) throw new Error(`${name} tool not registered`)
	return found
}

describe("memory tools", () => {
	afterEach(() => {
		vi.clearAllMocks()
	})

	it("stores durable memory through semantic deduplication", async () => {
		const result = await tool().execute({
			content: "Mary prefers concise answers.",
			tags: ["preference"],
		})

		expect(createMemoryStore).toHaveBeenCalled()
		expect(dedupStoreMemoryRecord).toHaveBeenCalledWith(memoryStoreMock, "Mary prefers concise answers.", {
			tags: ["preference"],
			metadata: undefined,
			dedupFilters: undefined,
		})
		expect(memoryStoreMock.store).not.toHaveBeenCalled()
		expect(result).toMatchObject({
			ok: true,
			data: { action: "stored", memory_id: "mem-generic" },
		})
	})

	it("passes explicit durable-memory metadata and dedup filters through remember_memory", async () => {
		await tool().execute({
			content: "Example Company synthesized research summary.",
			tags: ["securities", "EXAMPLE.US", "research-summary"],
			metadata: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "research-summary",
				primary_sector: "securities",
			},
			dedup_filters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "research-summary",
				source_task: "analyze-universe",
			},
		})

		expect(dedupStoreMemoryRecord).toHaveBeenCalledWith(memoryStoreMock, "Example Company synthesized research summary.", {
			tags: ["securities", "EXAMPLE.US", "research-summary"],
			metadata: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "research-summary",
			},
			dedupFilters: {
				domain: "securities",
				symbol: "EXAMPLE.US",
				kind: "research-summary",
				source_task: "analyze-universe",
			},
		})
	})

	it("lists semantic memories with metadata filters", async () => {
		memoryStoreMock.list.mockResolvedValueOnce({
			items: [
				{
					id: "mem-1",
					content: "Mary prefers concise answers.",
					tags: ["preference"],
					metadata: { domain: "profile" },
				},
			],
			total: 1,
			source: "mem0",
		})

		const result = await tool("list_memories").execute({
			limit: 10,
			domain: "profile",
			tags: ["preference"],
		})

		expect(memoryStoreMock.list).toHaveBeenCalledWith({
			limit: 10,
			offset: 0,
			filters: { domain: "profile", tags: ["preference"] },
		})
		expect(result).toMatchObject({
			ok: true,
			data: {
				memories: [expect.objectContaining({ memory_id: "mem-1", content: "Mary prefers concise answers." })],
				total: 1,
			},
		})
	})

	it.each([
		{ limit: 0 },
		{ limit: 51 },
		{ limit: 1.5 },
		{ offset: -1 },
		{ offset: 1.5 },
		{ offset: Number.MAX_SAFE_INTEGER + 1 },
	])("rejects invalid memory pagination before querying storage: %j", async (args) => {
		await expect(tool("list_memories").execute(args)).rejects.toThrow(/list_memories (limit|offset) must/)
		expect(memoryStoreMock.list).not.toHaveBeenCalled()
	})

	it("queries memory IDs only with structured filters", async () => {
		memoryStoreMock.queryIds.mockResolvedValueOnce([
			"00000000-0000-4000-8000-000000000001",
			"00000000-0000-4000-8000-000000000002",
		])

		const result = await tool("query_memory_ids").execute({
			text: "Example Company",
			text_fields: ["data", "textLemmatized"],
			tags_all: ["EXAMPLE.US"],
			tags_none: ["stale"],
			where: [{ field: "kind", op: "eq", value: "research-summary" }],
			date_field: "as_of",
			date_from: "2026-05-01",
			sort: [
				{ field: "as_of", direction: "desc" },
				{ field: "updatedAt", direction: "desc" },
			],
			limit: 500,
			offset: 100,
		})

		expect(result).toBe('["00000000-0000-4000-8000-000000000001","00000000-0000-4000-8000-000000000002"]')
		expect(memoryStoreMock.queryIds).toHaveBeenCalledWith({
			text: "Example Company",
			textFields: ["data", "textLemmatized"],
			tagsAll: ["EXAMPLE.US"],
			tagsAny: undefined,
			tagsNone: ["stale"],
			where: [{ field: "kind", op: "eq", value: "research-summary" }],
			dateField: "as_of",
			dateFrom: "2026-05-01",
			dateTo: undefined,
			sort: [
				{ field: "as_of", direction: "desc" },
				{ field: "updatedAt", direction: "desc" },
			],
			limit: 500,
			offset: 100,
		})
	})

	it("updates memories by id", async () => {
		await tool("update_memory").execute({
			memory_id: "mem-1",
			content: "Updated",
			tags: ["profile"],
			metadata: { source: "chat" },
		})

		expect(memoryStoreMock.update).toHaveBeenCalledWith("mem-1", {
			content: "Updated",
			tags: ["profile"],
			metadata: { source: "chat" },
		})
	})

	it("updates memory metadata without inventing a separate resolve action", async () => {
		vi.mocked(memoryStoreMock.update).mockResolvedValueOnce({
			id: "mem-durable",
			content: "Project planning meeting happened last week.",
			tags: undefined,
			metadata: { state: "completed" },
		})

		const result = await tool("update_memory").execute({
			memory_id: "mem-durable",
			metadata: { state: "completed" },
		})

		expect(memoryStoreMock.update).toHaveBeenCalledWith("mem-durable", {
			metadata: { state: "completed" },
		})
		const memoryMatcher: unknown = expect.objectContaining({ metadata: { state: "completed" } })
		expect(result).toMatchObject({
			ok: true,
			data: { memory: memoryMatcher },
		})
	})

	it("coerces non-string memory content instead of dropping it", async () => {
		await tool().execute({
			content: { task: "coffee" },
		})

		expect(dedupStoreMemoryRecord).toHaveBeenCalledWith(memoryStoreMock, '{"task":"coffee"}', {
			tags: undefined,
			metadata: undefined,
			dedupFilters: undefined,
		})
	})

	it("deletes memories by id", async () => {
		const result = await tool("delete_memory").execute({ memory_id: "mem-1" })

		expect(memoryStoreMock.delete).toHaveBeenCalledWith("mem-1")
		expect(result).toMatchObject({
			ok: true,
			data: { action: "deleted", memory_id: "mem-1", backend_deleted: true },
		})
	})

	it("reports no-op updates without touching the backend", async () => {
		const result = await tool("update_memory").execute({ memory_id: "mem-1" })

		expect(memoryStoreMock.update).not.toHaveBeenCalled()
		expect(result).toMatchObject({
			ok: true,
			data: { action: "ignored", memory_id: "mem-1" },
		})
	})
})
