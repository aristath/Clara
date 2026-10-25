import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord, memoryText } from "./records"
import { originalAccounts } from "./user-history"
import type { Settings } from "@clara/shared"
import * as memoryConfig from "./markdown-config"
import { consolidatePair, processMemoryCapture } from "./consolidation"
import { readConsolidation, readMemoryAlias } from "./consolidation-ledger"
import { parseConsolidationDecision, type ConsolidationAction, type MemoryJudge } from "./consolidation-judge"

import { createServer, type Server } from "node:http"
let embeddings: Server,
	baseUrl: string,
	failPreparation = false
beforeEach(async () => {
	failPreparation = false
	embeddings = createServer((req, res) => {
		let body = ""
		req.on("data", (b: Buffer) => {
			body += b.toString()
		})
		req.on("end", () => {
			if (failPreparation) {
				res.writeHead(503)
				res.end("{}")
				return
			}
			const { input } = JSON.parse(body) as { input: string[] }
			res.setHeader("Content-Type", "application/json")
			res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }))
		})
	})
	await new Promise<void>((r) => embeddings.listen(0, "127.0.0.1", r))
	baseUrl = `http://127.0.0.1:${(embeddings.address() as { port: number }).port}/v1`
})
const directories: string[] = []
afterEach(async () => {
	embeddings.closeAllConnections()
	await new Promise<void>((r) => embeddings.close(() => r()))
	vi.restoreAllMocks()
	for (const p of directories.splice(0)) rmSync(p, { recursive: true, force: true })
})
function engine(managed = true) {
	const root = mkdtempSync(join(tmpdir(), "clara-consolidation-test-"))
	directories.push(root)
	return new MarkdownMemoryEngine(root, { baseUrl, model: "test", dimensions: 2 }, managed ? "test" : undefined)
}
async function pair() {
	const e = engine()
	const old = await createMemoryRecord(
		e,
		{ body: "Rowan's dog Piko died." },
		{ operation_id: "old", original_account: "My dog was called Πίκο." },
	)
	const incoming = await createMemoryRecord(
		e,
		{ body: "Rowan's dog Piko died around 2011; Rowan is uncertain and still misses him terribly." },
		{ operation_id: "new", original_account: "Perhaps 2011; I still miss him terribly." },
	)
	return { e, old: await e.run("get", { id: old.id }), incoming: await e.run("get", { id: incoming.id }) }
}
it.each(["KEEP_EXISTING", "KEEP_NEW", "COMBINE", "KEEP_BOTH"] as ConsolidationAction[])(
	"applies %s and preserves the original accounts and saved IDs",
	async (action) => {
		const { e, old, incoming } = await pair()
		const combined = "Rowan's dog Piko (Πίκο) died around 2011; Rowan is uncertain and still misses him terribly."
		const judge = vi
			.fn<MemoryJudge>()
			.mockResolvedValueOnce({
				action,
				reason: "Test comparison",
				...(action === "COMBINE" ? { memory: combined } : {}),
			})
			.mockResolvedValue({ action: "KEEP_EXISTING", reason: "All information is present" })
		await consolidatePair(e, incoming.record.id, old, incoming, judge)
		expect((await e.run("stats", undefined)).records).toBe(action === "KEEP_BOTH" ? 2 : 1)
		if (action === "KEEP_BOTH") {
			expect(readMemoryAlias(e.root, old.record.id)).toBeUndefined()
			expect(readMemoryAlias(e.root, incoming.record.id)).toBeUndefined()
			return
		}
		const a = await e.run("get", { id: old.record.id }),
			b = await e.run("get", { id: incoming.record.id })
		expect(a).toEqual(b)
		expect(originalAccounts(a.record.body!, a.record.sources).map((a) => a.text)).toEqual([
			"My dog was called Πίκο.",
			"Perhaps 2011; I still miss him terribly.",
		])
		if (action === "COMBINE") {
			expect(memoryText(a.record)).toBe(combined)
			expect(a.record.id).not.toBe(old.record.id)
			expect(a.record.id).not.toBe(incoming.record.id)
		}
		const replay = await createMemoryRecord(
			e,
			{ body: memoryText(incoming.record) },
			{ operation_id: "new", original_account: "Perhaps 2011; I still miss him terribly." },
		)
		expect(replay).toMatchObject({ id: a.record.id, replayed: true })
	},
)
it("queues only new captures, retains pending siblings, and does not sweep existing records", async () => {
	const raw = engine(false)
	const old = await createMemoryRecord(raw, { body: "A historical memory." })
	const managed = new MarkdownMemoryEngine(raw.root, undefined, "test")
	const a = await createMemoryRecord(
		managed,
		{ body: "First distinct fact." },
		{ original_account: "One original message with both facts." },
	)
	const b = await createMemoryRecord(
		managed,
		{ body: "Second distinct fact." },
		{ original_account: "One original message with both facts." },
	)
	expect(Object.keys(readConsolidation(raw.root).pending).sort()).toEqual([a.id, b.id].sort())
	expect(readConsolidation(raw.root).pending[old.id]).toBeUndefined()
	const judge = vi.fn<MemoryJudge>().mockResolvedValue({ action: "KEEP_BOTH", reason: "Distinct facts" })
	await consolidatePair(
		managed,
		b.id,
		await managed.run("get", { id: a.id }),
		await managed.run("get", { id: b.id }),
		judge,
	)
	expect(judge.mock.calls[0].slice(0, 2)).toEqual(["First distinct fact.", "Second distinct fact."])
	expect((await raw.run("stats", undefined)).records).toBe(3)
})
it("preserves graph links and nested typed references through replacement", async () => {
	const { e, old, incoming } = await pair()
	const other = await e.run("create", {
		body: "A connected record.",
		links: [{ relation: "recalls", target: old.record.id }],
		taxonomies: { subject: [{ type: "list", items: [{ type: "reference", ref: old.record.id }] }] },
	})
	await consolidatePair(e, incoming.record.id, old, incoming, () =>
		Promise.resolve({
			action: "KEEP_NEW",
			reason: "More complete",
		}),
	)
	const changed = (await e.run("get", { id: other.id })).record
	expect(changed.links).toEqual([{ relation: "recalls", target: incoming.record.id }])
	expect(changed.taxonomies?.subject).toEqual([
		{ type: "list", items: [{ type: "reference", ref: incoming.record.id }] },
	])
	const graph = await e.run("links", { id: old.record.id, direction: "incoming" })
	expect(graph.edges).toContainEqual(expect.objectContaining({ from: other.id, to: incoming.record.id }))
	const many = await e.run("get-many", { ids: [old.record.id] })
	expect(many.items[0]).toMatchObject({ requested_id: old.record.id, record: { id: incoming.record.id } })
})
it.each([false, true])("recovers a restart across retirement (already deleted: %s)", async (alreadyDeleted) => {
	const { e, old, incoming } = await pair()
	const raw = e.raw.bind(e)
	let interrupted = false
	vi.spyOn(e, "raw").mockImplementation(async (command, input, options) => {
		if (command === "delete" && !interrupted) {
			interrupted = true
			if (alreadyDeleted) await raw("delete", input as { id: string; expected_hash: string }, options)
			throw new Error("Simulated process exit")
		}
		return raw(command, input, options)
	})
	await expect(
		consolidatePair(e, incoming.record.id, old, incoming, () =>
			Promise.resolve({
				action: "KEEP_NEW",
				reason: "More complete",
			}),
		),
	).rejects.toThrow("Simulated process exit")
	expect(readConsolidation(e.root).transaction).toBeDefined()
	const restarted = new MarkdownMemoryEngine(e.root)
	expect(memoryText((await restarted.run("get", { id: old.record.id })).record)).toContain("misses him terribly")
	expect((await restarted.run("stats", undefined)).records).toBe(1)
	expect(readConsolidation(e.root).transaction).toBeUndefined()
})
it("rejects a stale decision without deleting or overwriting a concurrent correction", async () => {
	const { e, old, incoming } = await pair()
	const judge: MemoryJudge = async () => {
		await e.run("patch", {
			id: old.record.id,
			expected_hash: old.hash,
			changes: { body: "A reviewed correction that must survive." },
		})
		return { action: "KEEP_NEW", reason: "Stale comparison" }
	}
	await expect(consolidatePair(e, incoming.record.id, old, incoming, judge)).rejects.toThrow("Memory changed")
	expect((await e.run("stats", undefined)).records).toBe(2)
	expect(memoryText((await e.run("get", { id: old.record.id })).record)).toContain("reviewed correction")
	expect(readConsolidation(e.root).transaction).toBeUndefined()
})
it("keeps both if a proposed combined memory loses information", async () => {
	const { e, old, incoming } = await pair()
	const judge = vi
		.fn<MemoryJudge>()
		.mockResolvedValueOnce({ action: "COMBINE", reason: "Same dog", memory: "Piko died." })
		.mockResolvedValue({
			action: "KEEP_NEW",
			reason: "The supplied account includes lost feelings and uncertainty",
		})
	expect(await consolidatePair(e, incoming.record.id, old, incoming, judge)).toMatchObject({ action: "KEEP_BOTH" })
	expect((await e.run("stats", undefined)).records).toBe(2)
})
it("keeps conflicting metadata and kinds separate", async () => {
	const { e, old, incoming } = await pair()
	await e.run("patch", {
		id: old.record.id,
		expected_hash: old.hash,
		changes: { extra: { metadata: { attribution: "Clara" } } },
	})
	await e.run("patch", {
		id: incoming.record.id,
		expected_hash: incoming.hash,
		changes: { extra: { metadata: { attribution: "Rowan" } } },
	})
	expect(
		await consolidatePair(
			e,
			incoming.record.id,
			await e.run("get", { id: old.record.id }),
			await e.run("get", { id: incoming.record.id }),
			() => Promise.resolve({ action: "KEEP_NEW", reason: "Similar words" }),
		),
	).toMatchObject({ action: "KEEP_BOTH" })
	expect((await e.run("stats", undefined)).records).toBe(2)
})
it("does not recreate a retired capture after its surviving memory was deliberately deleted", async () => {
	const { e, old, incoming } = await pair()
	await consolidatePair(e, incoming.record.id, old, incoming, () =>
		Promise.resolve({
			action: "KEEP_EXISTING",
			reason: "Test duplicate",
		}),
	)
	const doc = await e.run("get", { id: old.record.id })
	await e.run("delete", { id: doc.record.id, expected_hash: doc.hash })
	await expect(
		createMemoryRecord(
			e,
			{ body: memoryText(incoming.record) },
			{ operation_id: "new", original_account: "Perhaps 2011; I still miss him terribly." },
		),
	).rejects.toThrow("retired memory")
	expect((await e.run("stats", undefined)).records).toBe(0)
})
it("accepts only actionable decisions and complete combined text", () => {
	for (const value of [
		{ action: "UNCERTAIN", reason: "Unsure" },
		{ action: "COMBINE", reason: "Related" },
		{ action: "KEEP_NEW", reason: "Same", memory: "Unexpected rewrite" },
		{ action: "KEEP_BOTH", reason: "Different", delete: "all" },
	])
		expect(() => parseConsolidationDecision(JSON.stringify(value))).toThrow()
	expect(parseConsolidationDecision('{"action":"KEEP_BOTH","reason":"Different experiences"}')).toEqual({
		action: "KEEP_BOTH",
		reason: "Different experiences",
	})
})

it("does not enqueue an existing historical memory when an explicit create fails", async () => {
	const raw = engine(false)
	const old = await raw.run("create", { body: "An old memory that was never queued." })
	const managed = new MarkdownMemoryEngine(raw.root, undefined, "test")
	await expect(managed.run("create", { id: old.id, body: "A rejected duplicate identity." })).rejects.toThrow()
	expect(readConsolidation(raw.root).pending[old.id]).toBeUndefined()
})

it("does not merge distinct dates hidden in structured labels", async () => {
	const { e, old, incoming } = await pair()
	await e.run("patch", {
		id: old.record.id,
		expected_hash: old.hash,
		changes: { taxonomies: { year: [{ type: "time", time: { date: "2018" } }] } },
	})
	await e.run("patch", {
		id: incoming.record.id,
		expected_hash: incoming.hash,
		changes: { taxonomies: { year: [{ type: "time", time: { date: "2024" } }] } },
	})
	expect(
		await consolidatePair(
			e,
			incoming.record.id,
			await e.run("get", { id: old.record.id }),
			await e.run("get", { id: incoming.record.id }),
			() => Promise.resolve({ action: "KEEP_NEW", reason: "Similar text" }),
		),
	).toMatchObject({ action: "KEEP_BOTH" })
	expect((await e.run("stats", undefined)).records).toBe(2)
})

it("recovers a new combined record after interruption between its two retirements", async () => {
	const { e, old, incoming } = await pair()
	const raw = e.raw.bind(e)
	let deletions = 0
	vi.spyOn(e, "raw").mockImplementation(async (command, input, options) => {
		if (command === "delete" && ++deletions === 2) throw new Error("Interrupted second retirement")
		return raw(command, input, options)
	})
	const judge = vi
		.fn<MemoryJudge>()
		.mockResolvedValueOnce({
			action: "COMBINE",
			reason: "Related",
			memory: "Piko (Πίκο) was Rowan's dog; he died around 2011, though Rowan is uncertain, and Rowan misses him terribly.",
		})
		.mockResolvedValue({ action: "KEEP_EXISTING", reason: "Covered" })
	await expect(consolidatePair(e, incoming.record.id, old, incoming, judge)).rejects.toThrow(
		"Interrupted second retirement",
	)
	const restarted = new MarkdownMemoryEngine(e.root)
	const a = await restarted.run("get", { id: old.record.id }),
		b = await restarted.run("get", { id: incoming.record.id })
	expect(a).toEqual(b)
	expect((await restarted.run("stats", undefined)).records).toBe(1)
	expect(originalAccounts(a.record.body!, a.record.sources)).toHaveLength(2)
})
it("does not resurrect a capture deliberately deleted while its comparison was running", async () => {
	const { e, old, incoming } = await pair()
	const judge: MemoryJudge = async () => {
		await e.run("delete", { id: incoming.record.id, expected_hash: incoming.hash })
		return { action: "KEEP_EXISTING", reason: "Duplicate" }
	}
	await expect(consolidatePair(e, incoming.record.id, old, incoming, judge)).rejects.toThrow("no longer pending")
	expect((await e.run("stats", undefined)).records).toBe(1)
	expect(await e.run("get", { id: old.record.id })).toEqual(old)
})

it("keeps the first saved reference and retry valid through successive replacements", async () => {
	const { e, old, incoming } = await pair()
	const preferNew: MemoryJudge = () => Promise.resolve({ action: "KEEP_NEW", reason: "More complete" })
	await consolidatePair(e, incoming.record.id, old, incoming, preferNew)
	const third = await createMemoryRecord(
		e,
		{ body: memoryText(incoming.record) + " Rowan calls him Πίκο in Greek." },
		{ operation_id: "third", original_account: "I call him Πίκο in Greek." },
	)
	await consolidatePair(
		e,
		third.id,
		await e.run("get", { id: incoming.record.id }),
		await e.run("get", { id: third.id }),
		preferNew,
	)
	const first = await e.run("get", { id: old.record.id })
	expect(first.record.id).toBe(third.id)
	expect(originalAccounts(first.record.body!, first.record.sources)).toHaveLength(3)
	expect(
		await createMemoryRecord(
			e,
			{ body: memoryText(old.record) },
			{ operation_id: "old", original_account: "My dog was called Πίκο." },
		),
	).toMatchObject({ id: third.id, replayed: true })
	expect((await e.run("stats", undefined)).records).toBe(1)
})

it("consolidates different descriptive labels without mistaking them for conflicting facts", async () => {
	const { e, old, incoming } = await pair()
	for (const [doc, label] of [
		[old, "dogs"],
		[incoming, "grief"],
	] as const)
		await e.run("patch", {
			id: doc.record.id,
			expected_hash: doc.hash,
			changes: { taxonomies: { topics: [{ type: "text", text: label }] } },
		})
	await consolidatePair(
		e,
		incoming.record.id,
		await e.run("get", { id: old.record.id }),
		await e.run("get", { id: incoming.record.id }),
		() => Promise.resolve({ action: "KEEP_NEW", reason: "The richer account preserves everything." }),
	)
	const winner = await e.run("get", { id: incoming.record.id })
	expect(winner.record.taxonomies?.topics).toEqual([
		{ type: "text", text: "dogs" },
		{ type: "text", text: "grief" },
	])
	expect(Object.keys(readConsolidation(e.root).pending)).toHaveLength(0)
})

it("does not leave a provisional job after a rejected create", async () => {
	const e = engine()
	await expect(
		e.run("create", {
			id: "invalid",
			body: "Not saved",
			taxonomies: { year: [{ type: "time", time: { date: "bad-date" } }] },
		}),
	).rejects.toThrow()
	expect(readConsolidation(e.root).pending.invalid).toBeUndefined()
	expect((await e.run("stats", undefined)).records).toBe(0)
})

it("retains a merged memory as pending if embedding preparation fails, then finalizes on retry", async () => {
	const { e, old, incoming } = await pair()
	failPreparation = true
	await expect(
		consolidatePair(e, incoming.record.id, old, incoming, () =>
			Promise.resolve({ action: "KEEP_NEW", reason: "More complete" }),
		),
	).rejects.toThrow()
	expect(readConsolidation(e.root).pending[incoming.record.id]?.stage).toBe("unconsolidated")
	expect(memoryText((await e.run("get", { id: old.record.id })).record)).toContain("still misses")
	failPreparation = false
	vi.spyOn(memoryConfig, "markdownMemoryEngine").mockReturnValue(e)
	await processMemoryCapture({} as Settings, incoming.record.id)
	expect(readConsolidation(e.root).pending[incoming.record.id]).toBeUndefined()
})
