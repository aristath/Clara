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
			const filters = { domain: "profile", tags: ["paging"] }
			const first = await call("list_memories", filters)
			expect(first.data).toMatchObject({ total: 123, returned: 50, offset: 0, limit: 50, next_offset: 50 })
			expect(first.text).toContain("Returned 50 of 123 matching memories")
			expect(first.text).toContain("offset=50")
			const rendered = toolResultToText(first)
			expect(rendered.indexOf('"next_offset":50')).toBeLessThan(rendered.indexOf("Memory body"))
			const second = await call("list_memories", { ...filters, offset: first.data!.next_offset })
			expect(second.data).toMatchObject({ total: 123, returned: 50, offset: 50, next_offset: 100 })
			const last = await call("list_memories", { ...filters, offset: second.data!.next_offset })
			expect(last.data).toMatchObject({ total: 123, returned: 23, offset: 100, next_offset: null })
			expect(last.text).toContain("No more pages.")
			const memories = [first, second, last].flatMap((page) => page.data!.memories as { memory_id: string }[])
			expect(memories.map((memory) => memory.memory_id)).toEqual(
				Array.from({ length: 123 }, (_, i) => `memory-${String(122 - i).padStart(3, "0")}`),
			)
			expect((await call("list_memories", { ...filters, offset: 0 })).data).toEqual(first.data)
			expect((await call("list_memories", { ...filters, offset: 50, limit: 10 })).data).toMatchObject({
				total: 123,
				returned: 10,
				offset: 50,
				limit: 10,
				next_offset: 60,
			})
			expect((await call("list_memories", { ...filters, offset: 500 })).data).toMatchObject({
				total: 123,
				returned: 0,
				next_offset: null,
				memories: [],
			})
			expect((await call("list_memories", { domain: "missing" })).data).toMatchObject({
				total: 0,
				returned: 0,
				next_offset: null,
				memories: [],
			})
		})
	})

	it("exposes documented blocking contracts and rejects access while the old backend is selected", async () => {
		vi.spyOn(settingsModule, "loadSettings").mockResolvedValue({ ...settings, memoryStore: {} })
		for (const name of ["memory_record", "memory_query", "memory_vocabulary", "memory_graph"]) {
			const definition = getBuiltinToolDefinitions().find(
				(tool) => tool.type === "function" && tool.function.name === name,
			)
			expect(definition?.type === "function" && definition.function.description?.length).toBeGreaterThan(50)
			expect(toolExecutionPolicy(name).mode).toBe("wait")
			await expect(call(name, {})).rejects.toThrow("not enabled")
		}
	})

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
			expect((await call("list_memories", {})).data).toMatchObject({ total: 2 })
			await call("update_memory", { memory_id: "native-account", metadata: { topic: "music" } })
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
