import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, existsSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { reviewedMemoryPublisher } from "./revision-publication"
import { readConsolidation, recoverConsolidation, writeConsolidation, resolveMemoryId } from "./consolidation-ledger"
import type { RevisionPlan } from "./revision-model"

let root: string, engine: MarkdownMemoryEngine, embeddings: Server
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-discard-"))
	embeddings = createServer((req, res) => {
		let body = ""
		req.on("data", (part) => {
			body += String(part)
		})
		req.on("end", () => {
			const { input } = JSON.parse(body) as { input: string[] }
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify({ data: input.map((_text, index) => ({ index, embedding: [1, 0] })) }))
		})
	})
	await new Promise<void>((resolve) => embeddings.listen(0, "127.0.0.1", resolve))
	const { port } = embeddings.address() as { port: number }
	engine = new MarkdownMemoryEngine(root, { baseUrl: `http://127.0.0.1:${port}/v1`, model: "test", dimensions: 2 })
})
afterEach(async () => {
	vi.restoreAllMocks()
	await new Promise<void>((resolve) => embeddings.close(() => resolve()))
	rmSync(root, { recursive: true, force: true })
})
async function seed(body: string, aliases?: string[]) {
	const saved = await engine.run("create", {
		body,
		...(aliases
			? {
					taxonomies: {
						subject: [{ type: "text", text: "Clara" }],
						aliases: aliases.map((text) => ({ type: "text" as const, text })),
					},
				}
			: {}),
	})
	return engine.run("get", { id: saved.id })
}
const discard = (...ids: string[]): RevisionPlan => ({
	memories: [],
	discard: ids.map((id) => ({ id, reason: "A transient activity log without useful remaining substance." })),
	needs_context: [],
})

it("discards an existing memory without a replacement or alias, preserves unrelated records and replays its receipt", async () => {
	const target = await seed("I checked a service during one work session.")
	const history = await seed("Aristeidis described an important event and how it felt.")
	const publish = reviewedMemoryPublisher(engine, target, [target, history], true)
	expect(await publish(discard(target.record.id))).toEqual({ ids: [] })
	expect(await publish(discard(target.record.id))).toEqual({ ids: [] })
	await expect(engine.run("get", { id: target.record.id })).rejects.toMatchObject({ code: "not_found" })
	expect((await engine.run("get", { id: history.record.id })).hash).toBe(history.hash)
	expect(resolveMemoryId(root, target.record.id)).toBe(target.record.id)
	expect(existsSync(join(root, ".aliases"))).toBe(false)
	expect(readConsolidation(root).transaction).toBeUndefined()
})

it("acknowledges an explicitly discarded incoming capture without creating a placeholder memory", async () => {
	const incoming = await seed("A passing work log.")
	writeConsolidation(root, { version: 2, pending: { [incoming.record.id]: { owner: "ari", retryAt: 0 } } })
	const publish = reviewedMemoryPublisher(engine, incoming, [], false)
	expect(await publish(discard(incoming.record.id))).toEqual({ ids: [] })
	expect(readConsolidation(root).pending).toEqual({})
	expect((await engine.run("query", {})).items).toEqual([])
	expect(await publish(discard(incoming.record.id))).toEqual({ ids: [] })
})

it("rejects unknown, repeated, overlapping and stale discards before publication", async () => {
	const first = await seed("A temporary note.")
	const other = await seed("An unrelated personal account.")
	const publish = reviewedMemoryPublisher(engine, first, [first, other], true)
	await expect(publish(discard("unknown"))).rejects.toThrow("supplied")
	await expect(publish(discard(first.record.id, first.record.id))).rejects.toThrow("once")
	const conflict = discard(first.record.id)
	conflict.memories.push({
		title: "Retained",
		subject: "Retained",
		aliases: [],
		replaces: [first.record.id],
		text: "Retained text",
		taxonomies: {
			memory_type: [{ type: "text", text: "reflection" }],
			topics: [{ type: "text", text: "reflection" }],
		},
	})
	await expect(publish(conflict)).rejects.toThrow("replace")
	await engine.run("patch", {
		id: first.record.id,
		expected_hash: first.hash,
		changes: { body: "A newer meaningful revision." },
	})
	await expect(publish(discard(first.record.id))).rejects.toThrow("changed")
	expect((await engine.run("get", { id: first.record.id })).record.body).toBe("A newer meaningful revision.")
	expect((await engine.run("get", { id: other.record.id })).hash).toBe(other.hash)
	expect(readConsolidation(root).transaction).toBeUndefined()
})

it("finishes an interrupted multi-record discard and returns the same receipt after recovery", async () => {
	const first = await seed("First temporary log."),
		second = await seed("Second temporary log.")
	const history = await seed("A personal account that must remain intact.")
	const publish = reviewedMemoryPublisher(engine, first, [first, second, history], true)
	const raw = engine.raw.bind(engine)
	const fault = vi.spyOn(engine, "raw").mockImplementation(async (command, input, options) => {
		const result = await raw(command, input, options)
		if (command === "delete") throw new Error("Interrupted after durable deletion")
		return result
	})
	const plan = discard(first.record.id, second.record.id)
	await expect(publish(plan)).rejects.toThrow("Interrupted")
	expect(readConsolidation(root).transaction).toBeDefined()
	fault.mockRestore()
	await recoverConsolidation(new MarkdownMemoryEngine(root))
	expect(await publish(plan)).toEqual({ ids: [] })
	await expect(engine.run("get", { id: first.record.id })).rejects.toMatchObject({ code: "not_found" })
	await expect(engine.run("get", { id: second.record.id })).rejects.toMatchObject({ code: "not_found" })
	expect((await engine.run("get", { id: history.record.id })).hash).toBe(history.hash)
	expect(readConsolidation(root).transaction).toBeUndefined()
})

it("combines an approved replacement with an unrelated discard in the same durable publication", async () => {
	const retained = await seed("I learned a lasting preference.", ["A dated work log about something else"]),
		temporary = await seed("I checked a service once.")
	await engine.run("patch", {
		id: retained.record.id,
		expected_hash: retained.hash,
		changes: {
			taxonomies: { ...retained.record.taxonomies, tags: [{ type: "text", text: "obsolete-service-log" }] },
		},
	})
	const current = await engine.run("get", { id: retained.record.id })
	const publish = reviewedMemoryPublisher(engine, current, [current, temporary], true)
	const plan = discard(temporary.record.id)
	plan.memories.push({
		title: "My preference",
		subject: "Clara",
		aliases: [],
		replaces: [retained.record.id],
		text: "I prefer direct, clear explanations.",
		taxonomies: {
			memory_type: [{ type: "text", text: "preference" }],
			topics: [{ type: "text", text: "communication" }],
		},
	})
	expect(await publish(plan)).toEqual({ ids: [retained.record.id] })
	expect((await engine.run("get", { id: retained.record.id })).record.taxonomies?.aliases).toEqual([
		{ type: "text", text: "Clara" },
	])
	expect((await engine.run("get", { id: retained.record.id })).record.taxonomies?.tags).toBeUndefined()
	expect((await engine.run("get", { id: retained.record.id })).record.body).toBe(
		"I prefer direct, clear explanations.",
	)
	await expect(engine.run("get", { id: temporary.record.id })).rejects.toMatchObject({ code: "not_found" })
	expect(readConsolidation(root).transaction).toBeUndefined()
})
