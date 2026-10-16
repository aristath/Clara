import { createServer } from "node:http"
import { saveMarkdownLegacyMemory } from "../legacy/markdown-store"
import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Settings } from "$lib/types/settings"
import * as settingsModule from "../core/settings"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { callBuiltinTool, getBuiltinToolDefinitions } from "./registry"
import { runWithUserContext } from "../core/users"
import { toolExecutionPolicy } from "./execution-policy"
import { toolResultToText, type ToolResult } from "./types"

const settings: Settings = {
	llmBaseUrl: "http://unused.invalid/v1",
	llmApiKey: "test",
	defaultModel: "test",
	contextSize: 0,
	workspace: "/tmp",
	mcpServers: [],
	memoryStore: { backend: "markdown", mem0: { userId: "native-tools", collectionName: "ordinary" } },
}
afterEach(() => vi.restoreAllMocks())
async function call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
	const result = await callBuiltinTool(name, args)
	if (!result || typeof result === "string") throw new Error("Missing structured tool receipt")
	return result
}

describe("Markdown memory tools", () => {
	it("returns complete standalone legacy excerpts for structured, lexical and semantic recall without exposing originals", async () => {
		const embedded: string[] = []
		const server = createServer((request, response) => {
			let data = ""
			request.on("data", (chunk: Buffer) => {
				data += chunk.toString()
			})
			request.on("end", () => {
				const body = JSON.parse(data) as { input: string | string[] }
				const inputs = Array.isArray(body.input) ? body.input : [body.input]
				embedded.push(...inputs)
				response.writeHead(200, { "Content-Type": "application/json" })
				response.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [1, 0] })) }))
			})
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		try {
			const address = server.address()
			if (!address || typeof address === "string") throw new Error("No test address")
			const config: Settings = {
				...settings,
				memoryStore: {
					backend: "markdown",
					mem0: {
						embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
						embeddingModel: "test",
						embeddingDims: 2,
					},
				},
			}
			vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(config)
			await runWithUserContext("standalone-recall", async () => {
				const memory =
					"Before they met, Aristeidis saw Daphne’s Bumble profile and spontaneously super-liked her. " +
					"He remembers the moment clearly and had no plan. ".repeat(8)
				const saved = await saveMarkdownLegacyMemory(
					{
						capture_id: randomUUID(),
						accounts: [{ text: "Original-only-search-token: I just saw her and thought wow." }],
						metadata: { title: "First impression", memory, people: ["Aristeidis", "Daphne"] },
					},
					config,
				)
				expect(embedded).toEqual([]) // Even configured embeddings must not run while saving.
				for (const mode of ["structured", "lexical", "semantic", "hybrid"]) {
					const result = await call("memory_query", {
						collection: "legacy",
						mode,
						query:
							mode === "structured"
								? { ids: [saved.id] }
								: { text: mode === "lexical" ? "original-only-search-token" : "Daphne Bumble" },
					})
					expect(result.data).toMatchObject({
						mode: mode === "structured" ? "query" : mode,
						total: 1,
						items: [{ id: saved.id, excerpt: memory.trim(), body_start_line: 6, body_end_line: 6 }],
					})
					expect(JSON.stringify(result)).not.toContain("I just saw her")
				}
				expect(embedded.some((input) => input.includes("Aristeidis saw Daphne’s Bumble profile"))).toBe(true)
			})
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
	})

	it.each([
		{ limit: 0 },
		{ limit: 51 },
		{ limit: 1.5 },
		{ offset: -1 },
		{ offset: 1.5 },
		{ offset: Number.MAX_SAFE_INTEGER + 1 },
	])("rejects invalid memory query pagination: %j", async (query) => {
		vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
		await expect(call("memory_query", { query })).rejects.toThrow(/memory_query query\.(limit|offset) must/)
	})
	it("pages through all matching memories across migrated scopes and supports revisiting pages", async () => {
		const pagedSettings: Settings = {
			...settings,
			memoryStore: { backend: "markdown", mem0: { userId: "paging-tools", collectionName: "paged" } },
		}
		vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(pagedSettings)
		await runWithUserContext("paging-reader", async () => {
			const records = join(markdownMemoryEngine(pagedSettings).root, "records")
			mkdirSync(records, { recursive: true })
			// Newer records come from one migrated scope; older ones must remain reachable.
			for (let i = 0; i < 125; i++) {
				const id = `memory-${String(i).padStart(3, "0")}`
				const timestamp = new Date(Date.UTC(2020, 0, 1) + i * 1000).toISOString()
				const record = {
					format: 1,
					id,
					title: `Memory ${i}`,
					created_at: timestamp,
					updated_at: timestamp,
					taxonomies: {
						domain: [{ type: "text", text: i === 123 ? "other" : "profile" }],
						tags: [{ type: "text", text: i === 124 ? "other" : "paging" }],
						user_id: [{ type: "text", text: i < 23 ? "clara" : "ari" }],
					},
				}
				writeFileSync(join(records, `${id}.md`), `---\n${JSON.stringify(record)}\n---\nMemory body ${i}\n`)
			}
			const filters = {
				all: [
					{ taxonomy: "domain", op: "eq", value: { type: "text", text: "profile" } },
					{ taxonomy: "tags", op: "eq", value: { type: "text", text: "paging" } },
				],
				sort: [{ field: "updated_at", desc: true }],
			}
			const page = (options: Record<string, unknown> = {}) =>
				call("memory_query", { query: { ...filters, ...options } })
			const first = await page()
			expect(first.data).toMatchObject({ total: 123, returned: 50, offset: 0, limit: 50, next_offset: 50 })
			expect(first.text).toContain("Returned 50 of 123 matching memory candidates")
			expect(first.text).toContain("offset=50")
			const rendered = toolResultToText(first)
			expect(rendered.indexOf('"next_offset":50')).toBeLessThan(rendered.indexOf("Memory body"))
			const second = await page({ offset: first.data!.next_offset })
			expect(second.data).toMatchObject({ total: 123, returned: 50, offset: 50, next_offset: 100 })
			const last = await page({ offset: second.data!.next_offset })
			expect(last.data).toMatchObject({ total: 123, returned: 23, offset: 100, next_offset: null })
			expect(last.text).toContain("No more pages.")
			const memories = [first, second, last].flatMap((page) => page.data!.items as { id: string }[])
			expect(memories.map((memory) => memory.id)).toEqual(
				Array.from({ length: 123 }, (_, i) => `memory-${String(122 - i).padStart(3, "0")}`),
			)
			expect((await page({ offset: 0 })).data).toEqual(first.data)
			expect((await page({ offset: 50, limit: 10 })).data).toMatchObject({
				total: 123,
				returned: 10,
				offset: 50,
				limit: 10,
				next_offset: 60,
			})
			expect((await page({ offset: 500 })).data).toMatchObject({
				total: 123,
				returned: 0,
				next_offset: null,
				items: [],
			})
			expect(
				(await page({ all: [{ taxonomy: "domain", op: "eq", value: { type: "text", text: "missing" } }] }))
					.data,
			).toMatchObject({
				total: 0,
				returned: 0,
				next_offset: null,
				items: [],
			})
		})
	})

	it.each([undefined, "mem0"] as const)(
		"exposes documented blocking contracts and rejects unsupported backend %s",
		async (backend) => {
			vi.spyOn(settingsModule, "loadSettings").mockResolvedValue({ ...settings, memoryStore: { backend } })
			for (const name of ["memory_record", "memory_query", "memory_vocabulary", "memory_graph"]) {
				const definition = getBuiltinToolDefinitions().find(
					(tool) => tool.type === "function" && tool.function.name === name,
				)
				expect(definition?.type === "function" && definition.function.description?.length).toBeGreaterThan(50)
				expect(toolExecutionPolicy(name).mode).toBe("wait")
				await expect(call(name, {})).rejects.toThrow("Select Markdown files in Settings > Memory")
			}
		},
	)

	it("uses indexed queries, compact hits, selected reads, CAS edits, vocabulary and references through the actual registry", async () => {
		vi.spyOn(settingsModule, "loadSettings").mockResolvedValue(settings)
		await runWithUserContext("native-legacy-user", async () => {
			const created = await call("memory_record", {
				action: "create",
				record: {
					id: "native-account",
					title: "A recording session",
					body: "Literal ~/path and $HOME.\n",
					taxonomies: {
						people: [{ type: "reference", ref: "dimitra" }],
						event_time: [{ type: "time", time: { date: "2008" } }],
					},
				},
			})
			expect(created.data).toMatchObject({ id: "native-account", collection: "normal" })
			await call("memory_record", {
				action: "create",
				record: { id: "dimitra", title: "Dimitra", kind: "person" },
			})
			const query = await call("memory_query", {
				query: { all: [{ taxonomy: "people", op: "eq", value: { type: "reference", ref: "dimitra" } }] },
			})
			expect(query.data).toMatchObject({ exhaustive: true, total: 1 })
			const hits = query.data!.items as { id: string; hash: string }[]
			const read = await call("memory_record", { action: "read", ids: hits.map((hit) => hit.id) })
			expect(JSON.stringify(read.data)).toContain("Literal ~/path and $HOME.")
			await call("memory_record", {
				action: "patch",
				ids: [hits[0].id],
				expected_hash: hits[0].hash,
				record: { title: "Updated recording session" },
			})
			await expect(
				call("memory_record", { action: "delete", ids: [hits[0].id], expected_hash: hits[0].hash }),
			).rejects.toMatchObject({ code: "conflict" })
			const vocabulary = await call("memory_vocabulary", {})
			expect(vocabulary.data).toMatchObject({ names: ["event_time", "people"] })
			expect(vocabulary.data).not.toHaveProperty("items")
			expect((await call("memory_vocabulary", { name: "people" })).data).toMatchObject({ total: 1 })
			expect((await call("memory_graph", { id: "dimitra", direction: "incoming" })).data).toMatchObject({
				total: 1,
			})
			expect((await call("memory_query", { query: {} })).data).toMatchObject({ total: 2 })
			const current = await call("memory_record", { action: "read", ids: ["native-account"] })
			const documents = current.data!.items as { hash: string }[]
			await call("memory_record", {
				action: "patch",
				ids: ["native-account"],
				expected_hash: documents[0].hash,
				record: { taxonomies: { topic: [{ type: "text", text: "music" }] } },
			})
			const preserved = await call("memory_record", { action: "read", ids: ["native-account"] })
			expect(preserved.data).toMatchObject({
				items: [
					{
						record: {
							taxonomies: {
								people: [{ type: "reference", ref: "dimitra" }],
								event_time: [{ type: "time", time: { date: "2008" } }],
							},
						},
					},
				],
			})
			await expect(
				call("memory_record", { collection: "legacy", action: "create", record: { title: "Bypass" } }),
			).rejects.toThrow("capture-legacy-memory")
			await expect(call("memory_vocabulary", { collection: "someone-else" })).rejects.toThrow("normal or legacy")
		})
	})
})
