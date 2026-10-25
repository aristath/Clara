import { afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Settings } from "@clara/shared"
import { MarkdownMemoryEngine } from "./markdown-engine"
import * as config from "./markdown-config"
import { readConsolidation } from "./consolidation-ledger"
import { createMemoryRecord, memoryText } from "./records"
import { originalAccounts } from "./user-history"
import { splitMemoryCapture } from "./splitting-capture"
import type { SplitMemory, MemorySplitter } from "./splitting"

const roots: string[] = []
afterEach(() => {
	vi.restoreAllMocks()
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
const settings = {} as Settings
const parts: SplitMemory[] = [
	{
		text: "Rowan’s mother’s birthday is April 6; the year is not given.",
		taxonomies: {
			people: [{ type: "text", text: "Rowan’s mother" }],
			event_time: [{ type: "time", time: { unknown: true, description: "April 6; year not given" } }],
		},
	},
	{
		text: "Rowan said the fucking crash hurt; Rowan is unsure which forearm bone broke.",
		taxonomies: { people: [{ type: "text", text: "Rowan" }], topics: [{ type: "text", text: "bicycle crash" }] },
	},
]
async function seed() {
	const root = mkdtempSync(join(tmpdir(), "clara-split-capture-"))
	roots.push(root)
	const engine = new MarkdownMemoryEngine(root, undefined, "test")
	vi.spyOn(config, "markdownMemoryEngine").mockReturnValue(engine)
	const source = await createMemoryRecord(
		engine,
		{
			body: "My mother’s birthday is April 6. The fucking crash hurt; I’m unsure which forearm bone broke.",
			title: "Two things",
			taxonomies: { topics: [{ type: "text", text: "parent label" }] },
		},
		{ operation_id: "capture", original_account: "My exact account, with feelings and uncertainty." },
	)
	return { engine, source }
}
it("replaces a provisional memory with independently labelled unconsolidated parts, keeping retries usable", async () => {
	const { engine, source } = await seed()
	expect(readConsolidation(engine.root).pending[source.id].stage).toBe("provisional")
	const split = vi.fn<MemorySplitter>().mockResolvedValue(parts)
	await splitMemoryCapture(settings, source.id, split)
	const page = await engine.run("query", { limit: 10 })
	expect(page.total).toBe(2)
	const docs = (await engine.run("get-many", { ids: page.items.map((hit) => hit.id) })).items
	for (const part of parts) {
		const doc = docs.find((d) => memoryText(d.record) === part.text)!
		expect(doc.record.taxonomies).toEqual(part.taxonomies)
		expect(doc.record.title).toBeUndefined()
		expect(originalAccounts(doc.record.body!, doc.record.sources).map((a) => a.text)).toEqual([
			"My exact account, with feelings and uncertainty.",
		])
		expect(JSON.stringify(doc.record)).not.toContain("unconsolidated")
		expect(readConsolidation(engine.root).pending[doc.record.id].stage).toBe("unconsolidated")
	}
	await splitMemoryCapture(settings, source.id, split)
	expect(split).toHaveBeenCalledTimes(1)
	const retry = await createMemoryRecord(
		engine,
		{
			body: "My mother’s birthday is April 6. The fucking crash hurt; I’m unsure which forearm bone broke.",
			title: "Two things",
			taxonomies: { topics: [{ type: "text", text: "parent label" }] },
		},
		{ operation_id: "capture", original_account: "My exact account, with feelings and uncertainty." },
	)
	expect(retry).toMatchObject({ id: source.id, replayed: true })
})
it("recovers an interrupted split before a collection read without asking the model again", async () => {
	const { engine, source } = await seed()
	const raw = engine.raw.bind(engine)
	const interrupted = vi.spyOn(engine, "raw").mockImplementation(async (command, input, options) => {
		if (command === "create") throw new Error("Interrupted before second part")
		return raw(command, input, options)
	})
	const split = vi.fn<MemorySplitter>().mockResolvedValue(parts)
	await expect(splitMemoryCapture(settings, source.id, split)).rejects.toThrow("Interrupted")
	expect(readConsolidation(engine.root).transaction).toBeDefined()
	interrupted.mockRestore()
	const page = await engine.run("query", { limit: 10 })
	expect(page.total).toBe(2)
	expect(Object.values(readConsolidation(engine.root).pending).map((job) => job.stage)).toEqual([
		"unconsolidated",
		"unconsolidated",
	])
	expect(readConsolidation(engine.root).transaction).toBeUndefined()
	await splitMemoryCapture(settings, source.id, split)
	expect(split).toHaveBeenCalledTimes(1)
})
it("rejects a stale split after an edit and never resurrects a deleted provisional memory", async () => {
	const { engine, source } = await seed()
	const original = await engine.run("get", { id: source.id })
	await expect(
		splitMemoryCapture(settings, source.id, async () => {
			await engine.run("patch", {
				id: source.id,
				expected_hash: original.hash,
				changes: { body: "A concurrent correction must survive." },
			})
			return parts
		}),
	).rejects.toThrow("Memory changed")
	expect(memoryText((await engine.run("get", { id: source.id })).record)).toBe(
		"A concurrent correction must survive.",
	)
	await expect(
		splitMemoryCapture(settings, source.id, async () => {
			const current = await engine.run("get", { id: source.id })
			await engine.run("delete", { id: source.id, expected_hash: current.hash })
			return parts
		}),
	).rejects.toThrow("no longer pending")
	expect((await engine.run("stats", undefined)).records).toBe(0)
})
