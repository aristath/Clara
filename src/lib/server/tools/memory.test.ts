import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { callBuiltinTool, getBuiltinToolCatalog } from "./registry"
import type { ToolResult } from "./types"
import * as settingsModule from "../core/settings"
import { MarkdownMemoryEngine } from "../memory/markdown-engine"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { memoryRevisions } from "../memory/observations"
import { runWithUserContext } from "../core/users"
import { fixtureSession, fixtureMessage } from "../chat/file-test-support"
import { chatStore } from "../chat/file-store"
import type { Settings } from "@clara/shared"

const settings: Settings = {
	memoryEngine: "legacy",
	defaultModel: "test",
	llmBaseUrl: "http://unused.invalid",
	llmApiKey: "test",
	workspace: "/tmp",
	mcpServers: [],
	memoryStore: { userId: "tool-tests", embeddingBaseUrl: "http://127.0.0.1:1/v1" },
}
const call = async (name: string, args: Record<string, unknown>, invocationId = randomUUID()) => {
	const result = await callBuiltinTool(name, args, { sessionId: "memory-tools", invocationId })
	if (!result || typeof result === "string") throw new Error("Missing tool result")
	return result
}
const memory = (result: ToolResult) =>
	result.data as { id: string; content: string; title: string; metadata: Record<string, unknown> }
beforeEach(() => {
	vi.spyOn(settingsModule, "loadDeviceSettings").mockReturnValue(settings)
	settings.memoryStore!.collectionName = randomUUID()
})
afterEach(() => vi.restoreAllMocks())

it("exposes one native memory interface and no remember recipe", () => {
	const catalog = getBuiltinToolCatalog({ modelFacing: true }).map((t) => t.name)
	for (const name of [
		"memory_create",
		"memory_search",
		"memory_list",
		"memory_read",
		"memory_update",
		"memory_delete",
		"memory_vocabulary",
		"memory_graph",
	])
		expect(catalog).toContain(name)
	for (const name of ["memory_record", "memory_query", "remember"]) expect(catalog).not.toContain(name)
})

it("creates, retries, updates content/title/metadata, clears metadata, and returns saved records without evidence", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("memory-tool-crud", async () => {
		fixtureSession(chatStore(), "memory-tools")
		fixtureMessage(chatStore(), "memory-tools", "user", "Trim it. This is not testimony.")
		const invocation = randomUUID(),
			input = {
				content: "Literal Ελληνικά ~/notes\n```\n$HOME\n```",
				title: "A memory",
				metadata: { topics: ["garden"], outdated: true },
			}
		const first = memory(await call("memory_create", input, invocation))
		expect(first).toEqual({ id: first.id, ...input })
		expect(memory(await call("memory_create", input, invocation))).toEqual(first)
		const updated = memory(
			await call("memory_update", {
				id: first.id,
				content: "Revised",
				title: "New",
				metadata: { topics: ["music"] },
			}),
		)
		expect(updated).toEqual({ id: first.id, content: "Revised", title: "New", metadata: { topics: ["music"] } })
		expect(memory(await call("memory_update", { id: first.id, title: "" }))).toMatchObject({
			content: "Revised",
			title: "",
			metadata: { topics: ["music"] },
		})
		expect(memory(await call("memory_update", { id: first.id, metadata: {} })).metadata).toEqual({})
		const document = await markdownMemoryEngine(settings).run("get", { id: first.id })
		expect(document.record.body).toBe("Revised")
		expect(document.record.sources).toBeUndefined()
		expect(await call("memory_delete", { id: first.id })).toMatchObject({ ok: true, data: { id: first.id } })
	})
})

it("edits and deletes known IDs without any preceding read, and reports real observed conflicts with current content", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("memory-tool-conflicts", async () => {
		const engine = markdownMemoryEngine(settings)
		const first = await engine.run("create", { body: "Not read by Clara" })
		expect(memory(await call("memory_update", { id: first.id, content: "Edited directly" })).content).toBe(
			"Edited directly",
		)
		const other = await engine.run("create", { body: "Delete directly" })
		expect((await call("memory_delete", { id: other.id })).ok).toBe(true)
		const observed = await engine.run("get", { id: first.id })
		memoryRevisions("memory-tools", engine.root, [{ id: first.id, hash: observed.hash }])
		await engine.run("patch", {
			id: first.id,
			expected_hash: observed.hash,
			changes: { body: "A newer worker revision" },
		})
		const result = await call("memory_update", { id: first.id, content: "Clara's stale proposal" })
		expect(result).toMatchObject({
			ok: false,
			data: {
				conflict: true,
				current: { content: "A newer worker revision" },
				attempted: { id: first.id, content: "Clara's stale proposal" },
			},
		})
		expect(memory(await call("memory_update", { id: first.id, content: "Reconciled" })).content).toBe("Reconciled")
	})
})

it("lists every record with stable pagination, preserves typed metadata, and filters without a category", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("memory-tool-list", async () => {
		const ids: string[] = []
		for (let i = 0; i < 5; i++)
			ids.push(
				memory(
					await call("memory_create", {
						content: `Memory ${i}`,
						metadata: { year: i, event_time: { type: "time", time: { date: "2008", approximate: true } } },
					}),
				).id,
			)
		const seen: string[] = []
		let offset: number | null = 0
		do {
			const page = (await call("memory_list", { limit: "2", offset })).data!
			seen.push(...(page.items as { id: string }[]).map((m) => m.id))
			expect(page.exhaustive).toBe(true)
			offset = page.next_offset as number | null
		} while (offset !== null)
		expect(seen.sort()).toEqual(ids.sort())
		const filtered = (await call("memory_list", { filters: { all: [{ taxonomy: "year", op: "eq", value: 3 }] } }))
			.data!
		expect(filtered.total).toBe(1)
		const engine = markdownMemoryEngine(settings),
			document = await engine.run("get", { id: ids[0] })
		await engine.run("patch", {
			id: ids[0],
			expected_hash: document.hash,
			changes: { taxonomies: { friend: [{ type: "reference", ref: ids[0] }] } },
		})
		const record = memory(await call("memory_read", { id: ids[0] }))
		await call("memory_update", { id: record.id, metadata: record.metadata })
		const stored = await markdownMemoryEngine(settings).run("get", { id: record.id })
		expect(stored.record.taxonomies?.event_time).toEqual([
			{ type: "time", time: { date: "2008", approximate: true } },
		])
		expect(stored.record.taxonomies?.friend).toEqual([{ type: "reference", ref: ids[0] }])
		expect((await call("memory_graph", { id: ids[0] })).data?.edges).not.toEqual([])
		expect((await call("memory_vocabulary", {})).data?.names).toContain("year")
	})
})

it("uses no embedding for text mode, defaults to combined semantic search, and reports fallback", async () => {
	let embeddings = 0,
		fail = false
	const server = createServer((req, res) => {
		let bytes = ""
		req.on("data", (chunk) => (bytes += String(chunk)))
		req.on("end", () => {
			embeddings++
			if (fail) {
				res.writeHead(503)
				res.end("{}")
				return
			}
			const { input } = JSON.parse(bytes) as { input: string[] }
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }))
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const config = {
		...settings,
		memoryStore: {
			userId: "memory-search-tool",
			embeddingBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
			embeddingDims: 2,
		},
	}
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(config)
	try {
		await call("memory_create", { content: "UnusualNamePqz grows mangoes." })
		const text = await call("memory_search", { query: "UnusualNamePqz", mode: "text" })
		expect(text.data?.mode).toBe("text")
		expect(embeddings).toBe(0)
		expect(text.data?.items as unknown[]).toHaveLength(1)
		const semantic = await call("memory_search", { query: "tropical fruit" })
		expect(semantic.data?.mode).toBe("semantic")
		expect(embeddings).toBeGreaterThan(0)
		fail = true
		const fallback = await call("memory_search", { query: "UnusualNamePqz different query" })
		expect(fallback.data?.mode).toBe("text")
		expect(fallback.data?.degraded).not.toEqual([])
		expect(fallback.text).toContain("fallback")
	} finally {
		await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())))
	}
})

it("returns an actual in-flight write conflict and protects deletion of a newer record", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	await runWithUserContext("memory-midflight", async () => {
		const engine = markdownMemoryEngine(settings)
		const saved = await engine.run("create", { body: "Original" })
		const raw = engine.raw.bind(engine)
		let interrupted = false
		vi.spyOn(MarkdownMemoryEngine.prototype, "raw").mockImplementation(async (command, input, options) => {
			if (command === "update" && !interrupted) {
				interrupted = true
				const current = await raw("get", { id: saved.id }, options)
				await raw(
					"patch",
					{ id: saved.id, expected_hash: current.hash, changes: { body: "Concurrent writer won" } },
					options,
				)
			}
			return raw(command, input, options)
		})
		expect(await call("memory_update", { id: saved.id, content: "Stale full replacement" })).toMatchObject({
			ok: false,
			data: { conflict: true, current: { content: "Concurrent writer won" } },
		})
		const current = await engine.run("get", { id: saved.id })
		await engine.run("patch", {
			id: saved.id,
			expected_hash: current.hash,
			changes: { body: "A newer record to keep" },
		})
		expect(await call("memory_delete", { id: saved.id })).toMatchObject({
			ok: false,
			data: { conflict: true, current: { content: "A newer record to keep" }, attempted: { id: saved.id } },
		})
		expect((await engine.run("get", { id: saved.id })).record.body).toBe("A newer record to keep")
	})
})

it("recovers an accepted create after interruption following durable publication", async () => {
	vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
	const engine = markdownMemoryEngine(settings),
		raw = engine.raw.bind(engine),
		controller = new AbortController(),
		invocationId = randomUUID()
	let interrupted = false
	vi.spyOn(MarkdownMemoryEngine.prototype, "raw").mockImplementation(async (command, input, options) => {
		const result = await raw(command, input, options)
		if (command === "create" && !interrupted) {
			interrupted = true
			controller.abort(new Error("Reply lost after publication"))
			throw controller.signal.reason
		}
		return result
	})
	await expect(
		callBuiltinTool(
			"memory_create",
			{ content: "Durable memory" },
			{ sessionId: "memory-tools", invocationId, signal: controller.signal },
		),
	).rejects.toThrow("Reply lost")
	const saved = memory(await call("memory_create", { content: "Durable memory" }, invocationId))
	expect(saved.content).toBe("Durable memory")
	expect((await engine.run("query", {})).total).toBe(1)
})
