import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import type { Settings, MemoryTaxonomies } from "@clara/shared"
import * as config from "./markdown-config"
import * as llm from "../integrations/llm"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord, patchMemoryRecord, memoryText } from "./records"
import { originalAccounts } from "./user-history"
import { processMemoryCapture } from "./consolidation"
import { publishRevisions } from "./revision-publication"
import { revisionCandidates } from "./revision-candidates"
import {
	parseRevisionPlan,
	type MemoryRevision,
	type RevisionPlan,
	type RevisionRequest,
	type RevisionInput,
} from "./revision-model"
import {
	readConsolidation,
	finishConsolidation,
	writeConsolidation,
	recoverConsolidation,
} from "./consolidation-ledger"
let root: string,
	server: Server,
	engine: MarkdownMemoryEngine,
	old: MarkdownMemoryEngine,
	settings: Settings,
	embeddingInputs: string[],
	failEmbedding: boolean
const labels = (subject: string, aliases: string[] = []): MemoryTaxonomies => ({
	subject: [{ type: "text", text: subject }],
	aliases: aliases.map((text) => ({ type: "text", text })),
})
const revision = (subject: string, text: string, replaces: string[] = [], aliases: string[] = []): MemoryRevision => ({
	title: subject,
	subject,
	aliases,
	replaces,
	text,
	taxonomies: { memory_type: [{ type: "text", text: "event" }], topics: [{ type: "text", text: subject }] },
})
const plan = (memories: MemoryRevision[] = []): RevisionPlan => ({
	memories,
	needs_context: [],
})
async function seed(text: string, subject?: string, aliases: string[] = []) {
	const saved = await createMemoryRecord(old, {
		body: text,
		...(subject ? { taxonomies: labels(subject, aliases) } : {}),
	})
	return old.run("get", { id: saved.id })
}
async function capture(text: string, evidence?: string) {
	const saved = await createMemoryRecord(
		engine,
		{ body: text },
		{ ...(evidence ? { original_account: evidence } : {}) },
	)
	return engine.run("get", { id: saved.id })
}
const get = (id: string) => engine.run("get", { id })
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-revision-test-"))
	embeddingInputs = []
	failEmbedding = false
	server = createServer((req, res) => {
		let bytes = ""
		req.on("data", (b) => {
			bytes += String(b)
		})
		req.on("end", () => {
			if (failEmbedding) {
				res.writeHead(503)
				res.end("{}")
				return
			}
			const { input } = JSON.parse(bytes) as { input: string[] }
			embeddingInputs.push(...input)
			res.setHeader("content-type", "application/json")
			res.end(
				JSON.stringify({
					data: input.map((text, index) => ({
						index,
						embedding: text.includes("Mary") ? [1, 0, 0] : text.includes("Jane") ? [0, 1, 0] : [0, 0, 1],
					})),
				}),
			)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
	settings = {
		defaultModel: "test-main",
		llmBaseUrl: url,
		llmApiKey: "local",
		contextSize: 32768,
		workspace: "/tmp",
		mcpServers: [],
		memoryStore: {
			userId: "test",
			collectionName: "test",
			embeddingBaseUrl: url,
			embeddingModel: "test",
			embeddingDims: 3,
		},
	}
	engine = new MarkdownMemoryEngine(root, { baseUrl: url, model: "test", dimensions: 3 }, "test")
	old = new MarkdownMemoryEngine(root)
	vi.spyOn(config, "markdownMemoryEngine").mockReturnValue(engine)
	vi.spyOn(llm, "fetchModelContextWindow").mockResolvedValue(32768)
})
afterEach(async () => {
	vi.restoreAllMocks()
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
	rmSync(root, { recursive: true, force: true })
})
it("reviews and repairs a draft before any multi-subject account is published", async () => {
	const a = await seed("Jane is a library archivist.", "Jane Example", ["Jane"]),
		b = await seed("Sarah played cello.", "Sarah")
	const incoming = await capture(
		"I borrowed Jane’s library book; it was fucking useful. Sarah also played piano. LIBCAT means Library Catalogue.",
		"My exact original words, with uncertainty.",
	)
	const writer = plan([
		revision("Jane Example", "Jane is a archivist.", [a.record.id], ["Jane"]),
		revision("Sarah", "Sarah played cello and piano.", [b.record.id]),
		revision("Library Catalogue", "LIBCAT means Library Catalogue.", [], ["LIBCAT"]),
	])
	const reviewed = plan([
		revision(
			"Jane Example",
			"Jane was a library archivist. John borrowed her library book; it was fucking useful.",
			[a.record.id],
			["Jane"],
		),
		...writer.memories.slice(1),
	])
	const request: RevisionRequest = vi.fn(async (input: RevisionInput, proposed) => {
		expect(memoryText((await get(a.record.id)).record)).toBe("Jane is a library archivist.")
		expect((await engine.run("query", { limit: 100 })).total).toBe(3)
		expect(input.incoming.text).toBe(memoryText(incoming.record))
		return proposed ? reviewed : writer
	})
	await processMemoryCapture(settings, incoming.record.id, undefined, request)
	expect(request).toHaveBeenCalledTimes(2)
	const current = await get(a.record.id)
	expect(memoryText(current.record)).toContain("fucking useful")
	expect(current.record.created_at).toBe(a.record.created_at)
	expect(memoryText((await get(b.record.id)).record)).toContain("piano")
	expect((await engine.run("query", { limit: 100 })).total).toBe(3)
	expect(originalAccounts(current.record.body!, current.record.sources)[0].text).toBe(
		"My exact original words, with uncertainty.",
	)
	expect(readConsolidation(root).pending).toEqual({})
	expect(readConsolidation(root).transaction).toBeUndefined()
	expect(embeddingInputs.some((text) => text.includes("fucking useful"))).toBe(true)
})
it("uses supported topic and person aliases without expanding through ubiquitous people", async () => {
	const euc = await seed("John uses a library catalogue.", "Library Catalogue", ["LIBCAT"])
	const semina = await seed("John attended Jane Example’s library workshop.", "Jane Example", ["Jane"])
	for (let i = 0; i < 5; i++)
		await createMemoryRecord(old, {
			body: `Unrelated garden ${i}.`,
			taxonomies: {
				people: [{ type: "text", text: "John" }],
				topics: [{ type: "text", text: "gardening" }],
			},
		})
	const incoming = await capture("John told me about Jane and his LIBCAT.")
	const found = await revisionCandidates(engine, incoming.record.id)
	expect(found.documents.map((d) => d.record.id)).toEqual(expect.arrayContaining([euc.record.id, semina.record.id]))
	// Top semantic results may add a candidate, but person labels must not select every unrelated record.
	expect(found.documents.length).toBeLessThan(7)
})
it("reviews a mistaken no-change decision and adds the overlooked information", async () => {
	const prior = await seed("Mary plays bass.", "Mary"),
		incoming = await capture("Mary now teaches piano, too.")
	const request: RevisionRequest = vi.fn((_input, proposed) =>
		Promise.resolve(
			proposed
				? plan([revision("Mary", "Mary plays bass and now also teaches piano.", [prior.record.id])])
				: plan([revision("Mary", memoryText(prior.record), [prior.record.id])]),
		),
	)
	await processMemoryCapture(settings, incoming.record.id, undefined, request)
	expect(memoryText((await get(prior.record.id)).record)).toContain("also teaches piano")
	expect(request).toHaveBeenCalledTimes(2)
})
it("does not rewrite or re-embed an unchanged account when a repeat adds no evidence", async () => {
	const first = await capture("Mary plays bass.")
	await processMemoryCapture(settings, first.record.id, undefined, () =>
		Promise.resolve(plan([revision("Mary", "Mary plays bass.")])),
	)
	const prior = await get(first.record.id),
		incoming = await capture("Mary plays bass.")
	await engine.run("embed", { ids: [prior.record.id] })
	embeddingInputs = []
	const before = readFileSync(join(root, prior.path), "utf8")
	await processMemoryCapture(settings, incoming.record.id, undefined, () =>
		Promise.resolve(plan([revision("Mary", memoryText(prior.record), [prior.record.id])])),
	)
	expect(readFileSync(join(root, prior.path), "utf8")).toBe(before)
	expect(embeddingInputs.filter((text) => text.includes("subject"))).toHaveLength(0)
	expect((await get(incoming.record.id)).record.id).toBe(prior.record.id)
	expect(readConsolidation(root).pending).toEqual({})
})
it("reviews titles on creation and after edits while preserving the memory ID and original account", async () => {
	const original = "Mary teaches piano."
	const incoming = await capture(original, original)
	const run = async (title: string) =>
		processMemoryCapture(settings, incoming.record.id, undefined, (input, proposed) => {
			const result = revision("Mary", input.incoming.text)
			result.title = proposed ? title : "A draft title"
			return Promise.resolve(plan([result]))
		})
	await run("Mary’s piano teaching")
	const saved = await get(incoming.record.id)
	expect(saved.record.title).toBe("Mary’s piano teaching")
	expect(saved.record.body).toContain("# Mary’s piano teaching\n")
	expect(saved.record.taxonomies?.memory_type).toEqual([{ type: "text", text: "event" }])
	expect(readConsolidation(root).pending).toEqual({})
	await patchMemoryRecord(engine, saved.record.id, saved.hash, { body: "Mary teaches piano and plays bass." })
	expect(readConsolidation(root).pending[saved.record.id]).toEqual({ owner: "test", retryAt: 0 })
	await run("Mary’s musical life")
	const updated = await get(saved.record.id)
	expect(updated.record.title).toBe("Mary’s musical life")
	expect(updated.record.body).toContain("# Mary’s musical life\n")
	expect(updated.record.body).not.toContain("# Mary’s piano teaching")
	expect(updated.record.created_at).toBe(saved.record.created_at)
	expect(memoryText(updated.record)).toBe("Mary teaches piano and plays bass.")
	expect(originalAccounts(updated.record.body!, updated.record.sources).map((a) => a.text)).toEqual([original])
	expect(readConsolidation(root).pending).toEqual({})
})
it("keeps an edit queued when the previous publication is still awaiting embedding refresh", async () => {
	const incoming = await capture("Mary teaches piano.")
	await publishRevisions(engine, incoming, [], plan([revision("Mary", "Mary teaches piano.")]))
	expect(readConsolidation(root).transaction?.published).toBe(true)
	const saved = await get(incoming.record.id)
	await patchMemoryRecord(engine, saved.record.id, saved.hash, { body: "Mary now teaches violin." })
	await finishConsolidation(engine)
	expect(readConsolidation(root).transaction).toBeUndefined()
	expect(readConsolidation(root).pending[saved.record.id]).toEqual({ owner: "test", retryAt: 0 })
	expect(memoryText((await get(saved.record.id)).record)).toBe("Mary now teaches violin.")
})
it("attaches a new account only to the revised memory and leaves omitted candidates untouched", async () => {
	const jane = await seed("John attended a library workshop with Jane Example.", "Jane Example", ["Jane"]),
		nora = await seed("John attended a library workshop with Nora Example.", "Nora Example"),
		other = await seed("An account of another encounter.", "Another encounter")
	const text =
		"John dreamed that the library cancelled all its workshops. Jane was cheerful in the dream. He found the story interesting; she found it unconvincing. They never confirmed another workshop date; she stopped replying about the project a few weeks later."
	const incoming = await capture(text, text)
	await publishRevisions(
		engine,
		incoming,
		[jane, nora, other],
		plan([revision("Jane Example", `John attended a library workshop with Jane Example. ${text}`, [jane.record.id], ["Jane"])]),
	)
	await finishConsolidation(engine)
	const revised = await get(jane.record.id)
	expect(
		originalAccounts(revised.record.body!, revised.record.sources).some((account) => account.text === text),
	).toBe(true)
	expect((await get(nora.record.id)).hash).toBe(nora.hash)
	expect((await get(other.record.id)).hash).toBe(other.hash)
})
it("reviews metadata and adds supporting evidence without changing already-covered text", async () => {
	const jane = await seed("John attended a library workshop with Jane Example.", "Jane Example", ["Jane"]),
		other = await seed("John attended a library workshop with Nora Example.", "Nora Example")
	const text = "John attended a library workshop with Jane."
	const incoming = await capture(text, text)
	const result = revision("Jane Example", memoryText(jane.record), [jane.record.id], ["Jane"])
	result.title = "John’s library workshop with Jane"
	await publishRevisions(engine, incoming, [jane, other], plan([result]))
	await finishConsolidation(engine)
	const covered = await get(jane.record.id)
	expect(covered.record.title).toBe("John’s library workshop with Jane")
	expect(covered.record.taxonomies?.topics).toEqual([{ type: "text", text: "Jane Example" }])
	expect(memoryText(covered.record)).toBe(memoryText(jane.record))
	expect(
		originalAccounts(covered.record.body!, covered.record.sources).some((account) => account.text === text),
	).toBe(true)
	expect((await get(other.record.id)).hash).toBe(other.hash)
})
it("gathers all known fragments and permits distinct dates in the final coherent account", async () => {
	const a = await seed("Mary played bass in 2005.", "Mary"),
		b = await seed("Mary teaches piano in 2026.", "Mary")
	await old.run("patch", {
		id: a.record.id,
		expected_hash: a.hash,
		changes: { taxonomies: { event_time: [{ type: "time", time: { date: "2005" } }] } },
	})
	const aa = await get(a.record.id),
		incoming = await capture("Mary plays guitar, too.")
	const output = revision("Mary", "Mary played bass in 2005, teaches piano in 2026, and plays guitar.", [
		a.record.id,
		b.record.id,
	])
	output.taxonomies = {
		...output.taxonomies,
		event_time: [
			{ type: "time", time: { date: "2005" } },
			{ type: "time", time: { date: "2026" } },
		],
	}
	await processMemoryCapture(settings, incoming.record.id, undefined, (input) => {
		expect(input.existing.map((d) => d.id)).toEqual(expect.arrayContaining([a.record.id, b.record.id]))
		return Promise.resolve(plan([output]))
	})
	const final = await get(a.record.id)
	expect(final.record.id).toBe(aa.record.id)
	expect(final.record.created_at).toBe(aa.record.created_at)
	expect((await get(b.record.id)).record.id).toBe(final.record.id)
	expect(final.record.taxonomies?.event_time).toHaveLength(2)
})
it.each(["edit", "delete"] as const)("rejects a proposed revision after a concurrent %s", async (action) => {
	const prior = await seed("Mary plays bass.", "Mary"),
		incoming = await capture("Mary teaches piano.")
	const request: RevisionRequest = async (_input, proposed) => {
		if (proposed) {
			if (action === "edit")
				await engine.run("patch", {
					id: prior.record.id,
					expected_hash: prior.hash,
					changes: { body: "My manual correction wins." },
				})
			else await engine.run("delete", { id: prior.record.id, expected_hash: prior.hash })
		}
		return Promise.resolve(plan([revision("Mary", "Mary plays bass and teaches piano.", [prior.record.id])]))
	}
	await expect(processMemoryCapture(settings, incoming.record.id, undefined, request)).rejects.toThrow(
		/changed|deleted/,
	)
	expect(memoryText((await get(incoming.record.id)).record)).toBe("Mary teaches piano.")
	expect(readConsolidation(root).pending[incoming.record.id]).toBeDefined()
	if (action === "edit") expect(memoryText((await get(prior.record.id)).record)).toBe("My manual correction wins.")
	else await expect(get(prior.record.id)).rejects.toThrow()
})
it("does not reimport removed information from old original accounts", async () => {
	const saved = await createMemoryRecord(
		old,
		{ body: "Mary teaches piano." },
		{ original_account: "Mary teaches piano. A removed private fact." },
	)
	const incoming = await capture("Mary also plays bass.")
	await processMemoryCapture(settings, incoming.record.id, undefined, (input) => {
		expect(JSON.stringify(input.existing)).not.toContain("removed private fact")
		return Promise.resolve(plan([revision("Mary", "Mary teaches piano and plays bass.", [saved.id])]))
	})
	expect(memoryText((await get(saved.id)).record)).not.toContain("removed private fact")
})
it("keeps a failed review pending without publishing its successful draft", async () => {
	const prior = await seed("Mary plays bass.", "Mary"),
		incoming = await capture("Mary also teaches piano.")
	await expect(
		processMemoryCapture(settings, incoming.record.id, undefined, (_input, proposed) => {
			if (proposed) throw new Error("Review unavailable")
			return Promise.resolve(plan([revision("Mary", "Mary plays bass and teaches piano.", [prior.record.id])]))
		}),
	).rejects.toThrow("Review unavailable")
	expect((await get(prior.record.id)).hash).toBe(prior.hash)
	expect((await get(incoming.record.id)).hash).toBe(incoming.hash)
	expect(readConsolidation(root).pending[incoming.record.id]).toBeDefined()
})
it("finishes an interrupted multi-account publication from its journal without another model request", async () => {
	const a = await seed("Mary plays bass.", "Mary"),
		b = await seed("Jane is a archivist.", "Jane"),
		incoming = await capture("Mary teaches piano. Jane binds library books.")
	const original = engine.raw.bind(engine)
	let writes = 0
	const interrupted = vi.spyOn(engine, "raw").mockImplementation(async (command, input, options) => {
		if (command === "update" && ++writes === 2) throw new Error("Interrupted")
		return original(command, input, options)
	})
	await expect(
		publishRevisions(
			engine,
			incoming,
			[a, b],
			plan([
				revision("Mary", "Mary plays bass and teaches piano.", [a.record.id]),
				revision("Jane", "Jane is a archivist and binds library books.", [b.record.id]),
			]),
		),
	).rejects.toThrow("Interrupted")
	interrupted.mockRestore()
	const result = await get(a.record.id)
	expect(memoryText(result.record)).toContain("piano")
	expect(memoryText((await get(b.record.id)).record)).toContain("motorcycles")
	await finishConsolidation(engine)
	expect(readConsolidation(root).transaction).toBeUndefined()
	expect(readConsolidation(root).pending).toEqual({})
})
it("keeps published accounts readable while embedding refresh is deferred and respects subsequent edits", async () => {
	const prior = await seed("Mary plays bass.", "Mary"),
		incoming = await capture("Mary teaches piano.")
	await publishRevisions(
		engine,
		incoming,
		[prior],
		plan([revision("Mary", "Mary plays bass and teaches piano.", [prior.record.id])]),
	)
	failEmbedding = true
	await expect(finishConsolidation(engine)).rejects.toThrow()
	const current = await get(prior.record.id)
	expect(memoryText(current.record)).toContain("piano")
	await engine.run("patch", {
		id: current.record.id,
		expected_hash: current.hash,
		changes: { body: "My correction after publication." },
	})
	failEmbedding = false
	await finishConsolidation(engine)
	expect(memoryText((await get(prior.record.id)).record)).toBe("My correction after publication.")
	expect(readConsolidation(root).pending).toEqual({})
})
it.each(["provisional", "unconsolidated"])(
	"integrates legacy %s work directly without re-splitting or a historical sweep",
	async (stage) => {
		const untouched = await seed("Unrelated historical account."),
			incoming = await capture("Mary plays bass.")
		writeFileSync(
			join(root, ".consolidation.json"),
			JSON.stringify({ version: 1, pending: { [incoming.record.id]: { owner: "test", stage, retryAt: 0 } } }),
		)
		let count = 0
		await processMemoryCapture(settings, incoming.record.id, undefined, () => {
			count++
			return Promise.resolve(plan([revision("Mary", "Mary plays bass.")]))
		})
		expect(count).toBe(2)
		expect((await get(untouched.record.id)).hash).toBe(untouched.hash)
		expect(readConsolidation(root).version).toBe(2)
		expect(readConsolidation(root).pending).toEqual({})
		expect(readFileSync(join(root, ".consolidation.json"), "utf8")).not.toContain("stage")
	},
)
it("rejects unknown references and malformed metadata before publication", async () => {
	expect(() =>
		parseRevisionPlan(
			JSON.stringify(
				plan([
					{ ...revision("X", "X"), taxonomies: { time: [{ type: "time", time: { date: "2026-99-01" } }] } },
				]),
			),
		),
	).toThrow("taxonomy")
	const incoming = await capture("Mary plays bass.")
	await expect(
		publishRevisions(engine, incoming, [], plan([revision("Mary", "Mary plays bass.", ["not-supplied"])])),
	).rejects.toThrow("not supplied")
	expect(readConsolidation(root).pending[incoming.record.id]).toBeDefined()
})
it("reviews corrections across two people without combining their identities", async () => {
	const alex = await seed("Alice and John ran a library workshop for a decade.", "Alice Example"),
		anna = await seed("Beth Example taught a library workshop with Alice.", "Beth Example")
	const incoming = await capture(
		"I meant Beth Example’s library workshop, not Alice Example’s. Alice taught once; Beth taught for a decade.",
	)
	const revisions = plan([
		revision("Alice Example", "John attended Alice Example’s library workshop once.", [alex.record.id]),
		revision(
			"Beth Example",
			"Beth Example taught a library workshop with Alice; she and John ran the workshop for a decade.",
			[anna.record.id],
		),
	])
	await processMemoryCapture(settings, incoming.record.id, undefined, () => Promise.resolve(revisions))
	expect(memoryText((await get(alex.record.id)).record)).not.toContain("decade")
	expect(memoryText((await get(anna.record.id)).record)).toContain("decade")
	expect((await get(alex.record.id)).record.taxonomies?.aliases).not.toContainEqual({
		type: "text",
		text: "Beth Example",
	})
})
it("can fetch context requested by the reviewer and accounts for a previously overlooked subject", async () => {
	const myra = await seed("Mary plays bass.", "Mary"),
		incoming = await capture("Mary plays bass; Rowan now rides a bicycle.")
	let reviewed = false
	const request: RevisionRequest = (_input, proposed) => {
		if (proposed && !reviewed) {
			reviewed = true
			return Promise.resolve({ ...plan(), needs_context: ["Rowan’s bicycle"] })
		}
		return Promise.resolve(
			reviewed
				? plan([
						revision("Rowan’s bicycle", "Rowan rides a bicycle."),
						revision("Mary", memoryText(myra.record), [myra.record.id]),
					])
				: plan([revision("Mary", memoryText(myra.record), [myra.record.id])]),
		)
	}
	await processMemoryCapture(settings, incoming.record.id, undefined, request)
	const page = await engine.run("query", { limit: 100 })
	expect(page.total).toBe(2)
	expect(page.items.some((d) => d.excerpt.includes("rides a bicycle"))).toBe(true)
	expect(readConsolidation(root).pending).toEqual({})
})
it("never loops indefinitely when the model repeatedly requests the same unavailable context", async () => {
	const incoming = await capture("Rowan mentioned a bicycle.")
	let requests = 0
	await expect(
		processMemoryCapture(settings, incoming.record.id, undefined, () => {
			requests++
			return Promise.resolve({ ...plan(), needs_context: ["unknown bicycle"] })
		}),
	).rejects.toThrow(/context/)
	expect(requests).toBe(2)
	expect(readConsolidation(root).pending[incoming.record.id]).toBeDefined()
})
it("preserves identical capture retries after one account updates several compiled memories", async () => {
	const myra = await seed("Mary plays bass.", "Mary"),
		semina = await seed("Jane is a archivist.", "Jane")
	const record = { body: "Mary teaches piano. Jane binds library books." },
		evidence = { operation_id: "same-capture", original_account: "The original disclosure." }
	const incoming = await createMemoryRecord(engine, record, evidence)
	await processMemoryCapture(settings, incoming.id, undefined, () =>
		Promise.resolve(
			plan([
				revision("Mary", "Mary plays bass and teaches piano.", [myra.record.id]),
				revision("Jane", "Jane is a archivist and binds library books.", [semina.record.id]),
			]),
		),
	)
	const retry = await createMemoryRecord(engine, record, evidence)
	expect(retry.replayed).toBe(true)
	expect((await engine.run("query", { limit: 100 })).total).toBe(2)
	await expect(createMemoryRecord(engine, { body: "Edited payload" }, evidence)).rejects.toThrow(
		"different or edited content",
	)
})
it("preserves graph links and typed references when old fragments are incorporated", async () => {
	const a = await seed("Mary plays bass.", "Mary"),
		b = await seed("Mary teaches piano.", "Mary")
	const linked = await createMemoryRecord(old, {
		body: "Linked account.",
		links: [{ relation: "about", target: b.record.id }],
		taxonomies: { friend: [{ type: "reference", ref: b.record.id }] },
	})
	const incoming = await capture("Mary also plays guitar.")
	await processMemoryCapture(settings, incoming.record.id, undefined, () =>
		Promise.resolve(
			plan([revision("Mary", "Mary plays bass and guitar and teaches piano.", [a.record.id, b.record.id])]),
		),
	)
	const updated = await get(linked.id)
	expect(updated.record.links).toContainEqual({ relation: "about", target: a.record.id })
	expect(updated.record.taxonomies?.friend).toContainEqual({ type: "reference", ref: a.record.id })
})
it("handles a candidate set larger than the request window in temporary reviewed subject groups", async () => {
	vi.mocked(llm.fetchModelContextWindow).mockResolvedValue(20000)
	settings.contextSize = 20000
	const records = []
	for (const subject of ["Mary", "Jane", "Sarah"]) {
		records.push(await seed(`${subject}: ` + "A detailed recollection. ".repeat(300), subject))
	}
	const incoming = await capture("Mary plays bass. Jane binds library books. Sarah plays cello.")
	let routing = 0,
		groups = 0
	const request: RevisionRequest = (input, proposed) => {
		if (proposed && !input.focus && !input.routing) return Promise.resolve(proposed)
		if (input.routing) {
			routing++
			return Promise.resolve(
				plan([
					revision("Mary", "Mary plays bass."),
					revision("Jane", "Jane binds library books."),
					revision("Sarah", "Sarah plays cello."),
				]),
			)
		}
		groups++
		expect(input.focus).toBeDefined()
		const existing = input.existing.find((m) => m.text.startsWith(input.focus!.subject + ":"))!
		return Promise.resolve(
			plan([revision(input.focus!.subject, existing.text + " " + input.focus!.text, [existing.id])]),
		)
	}
	await processMemoryCapture(settings, incoming.record.id, undefined, request)
	expect(routing).toBe(2)
	expect(groups).toBe(6)
	for (const record of records) expect(memoryText((await get(record.record.id)).record).length).toBeGreaterThan(7000)
	expect(readConsolidation(root).pending).toEqual({})
})
it.each(["edit", "delete"] as const)(
	"rejects a stale plan after the incoming account is manually %s",
	async (action) => {
		const prior = await seed("Mary plays bass.", "Mary"),
			incoming = await capture("Mary teaches piano.")
		await expect(
			processMemoryCapture(settings, incoming.record.id, undefined, async (_input, proposed) => {
				if (proposed) {
					if (action === "edit")
						await engine.run("patch", {
							id: incoming.record.id,
							expected_hash: incoming.hash,
							changes: { body: "Mary teaches violin." },
						})
					else await engine.run("delete", { id: incoming.record.id, expected_hash: incoming.hash })
				}
				return plan([revision("Mary", "Mary plays bass and teaches piano.", [prior.record.id])])
			}),
		).rejects.toThrow(/changed|deleted|pending/)
		expect((await get(prior.record.id)).hash).toBe(prior.hash)
		if (action === "edit") expect(memoryText((await get(incoming.record.id)).record)).toBe("Mary teaches violin.")
		else await expect(get(incoming.record.id)).rejects.toThrow()
	},
)
it.each([false, true])(
	"acknowledges a legacy retired pending ID without revising its survivor (deleted=%s)",
	async (deleted) => {
		const prior = await seed("Mary plays bass.", "Mary"),
			incoming = await capture("Mary plays bass.")
		await processMemoryCapture(settings, incoming.record.id, undefined, () =>
			Promise.resolve(plan([revision("Mary", memoryText(prior.record), [prior.record.id])])),
		)
		const reviewed = await get(prior.record.id)
		const ledger = readConsolidation(root)
		ledger.pending[incoming.record.id] = { owner: "test", retryAt: 0 }
		writeConsolidation(root, ledger)
		if (deleted) {
			const doc = await get(prior.record.id)
			await engine.run("delete", { id: doc.record.id, expected_hash: doc.hash })
		}
		const request: RevisionRequest = vi.fn(() => {
			throw new Error("An already retired input must not be revised")
		})
		await processMemoryCapture(settings, incoming.record.id, undefined, request)
		expect(request).not.toHaveBeenCalled()
		expect(readConsolidation(root).pending).toEqual({})
		if (deleted) await expect(get(prior.record.id)).rejects.toThrow()
		else expect((await get(prior.record.id)).hash).toBe(reviewed.hash)
	},
)
it("preserves existing typed identity links when the model supplies only descriptive metadata", async () => {
	const target = await seed("A linked subject.", "Linked subject")
	const saved = await createMemoryRecord(old, {
		body: "Mary plays bass.",
		taxonomies: { ...labels("Mary"), friend: [{ type: "reference", ref: target.record.id }] },
	})
	const incoming = await capture("Mary teaches piano.")
	await processMemoryCapture(settings, incoming.record.id, undefined, () =>
		Promise.resolve(plan([revision("Mary", "Mary plays bass and teaches piano.", [saved.id])])),
	)
	expect((await get(saved.id)).record.taxonomies?.friend).toContainEqual({ type: "reference", ref: target.record.id })
})

it("recovers an old interrupted split publication and integrates its queued children as they stand", async () => {
	const incoming = await capture("Mary plays bass. Jane binds library books.")
	const ledger = {
		version: 1,
		pending: { [incoming.record.id]: { owner: "test", stage: "provisional", retryAt: 0 } },
		transaction: {
			capture: incoming.record.id,
			writes: [
				{ record: { id: "legacy-myra", body: "Mary plays bass.", taxonomies: labels("Mary") } },
				{ record: { id: "legacy-semina", body: "Jane binds library books.", taxonomies: labels("Jane") } },
			],
			retire: [{ id: incoming.record.id, hash: incoming.hash, target: "legacy-myra" }],
			pending: {
				[incoming.record.id]: null,
				"legacy-myra": { owner: "test", stage: "unconsolidated", retryAt: 0 },
				"legacy-semina": { owner: "test", stage: "unconsolidated", retryAt: 0 },
			},
		},
	}
	writeFileSync(join(root, ".consolidation.json"), JSON.stringify(ledger))
	await recoverConsolidation(engine)
	let requests = 0
	await processMemoryCapture(settings, "legacy-myra", undefined, (input) => {
		requests++
		expect(input.incoming.text).toBe("Mary plays bass.")
		return Promise.resolve(plan([revision("Mary", input.incoming.text)]))
	})
	expect(requests).toBe(2)
	expect((await engine.run("query", { limit: 100 })).total).toBe(2)
	expect(Object.keys(readConsolidation(root).pending)).toEqual(["legacy-semina"])
	expect(readFileSync(join(root, ".consolidation.json"), "utf8")).not.toContain("stage")
})

it("stops context requests that change their wording without finding any additional accounts", async () => {
	const incoming = await capture("Rowan mentioned a bicycle.")
	let requests = 0
	await expect(
		processMemoryCapture(settings, incoming.record.id, undefined, () =>
			Promise.resolve({ ...plan(), needs_context: [`Unresolved search ${++requests}`] }),
		),
	).rejects.toThrow(/context/)
	expect(requests).toBe(2)
	expect(readConsolidation(root).pending[incoming.record.id]).toBeDefined()
})

it("supplies an established subject and its aliases separately from general metadata", async () => {
	const prior = await seed("Rowan plays cello.", "Rowan Voss", ["Ro"]),
		incoming = await capture("Ro teaches piano.")
	await processMemoryCapture(settings, incoming.record.id, undefined, (input) => {
		const known = input.existing.find((m) => m.id === prior.record.id)!
		expect(known).toMatchObject({ subject: "Rowan Voss", aliases: ["Ro"] })
		expect(known.taxonomies).not.toHaveProperty("subject")
		expect(known.taxonomies).not.toHaveProperty("aliases")
		return Promise.resolve(
			plan([revision("Rowan Voss", "Rowan Voss plays cello and teaches piano.", [prior.record.id], ["Ro"])]),
		)
	})
	expect((await get(prior.record.id)).record.taxonomies?.subject).toEqual([{ type: "text", text: "Rowan Voss" }])
})
it("does not route established accounts through a broad topic merely mentioned in the incoming text", async () => {
	const myra = await seed("Mary plays bass.", "Mary")
	for (let i = 0; i < 8; i++)
		await createMemoryRecord(old, {
			body: `A separate person ${i}.`,
			taxonomies: {
				...labels(`Person ${i}`),
				...(i < 3 ? { topics: [{ type: "text" as const, text: "relationships" }] } : {}),
			},
		})
	const incoming = await capture("Mary discussed relationships and her bass playing.")
	const found = await revisionCandidates(engine, incoming.record.id)
	expect(found.documents.map((d) => d.record.id)).toEqual([myra.record.id])
})

it("can publish a reviewed identity correction without replacing the account ID", async () => {
	const prior = await seed("Rowan plays cello.", "Rowan Voss", ["Ro"]),
		incoming = await capture("I got Rowan's surname wrong: it is Moss, not Voss.")
	await processMemoryCapture(settings, incoming.record.id, undefined, () =>
		Promise.resolve(plan([revision("Rowan Moss", "Rowan Moss plays cello.", [prior.record.id], ["Ro"])])),
	)
	expect((await get(prior.record.id)).record.taxonomies?.subject).toEqual([{ type: "text", text: "Rowan Moss" }])
	expect(readConsolidation(root).pending[incoming.record.id]).toBeUndefined()
})
it.each(["Rowan Voss", "Rowan Moss"])(
	"keeps the established ID while incorporating an older fragment under %s",
	async (subject) => {
		const legacy = await createMemoryRecord(old, {
			created_at: "2000-01-01T00:00:00Z",
			body: "Rowan played cello.",
		})
		const existing = await createMemoryRecord(old, {
			created_at: "2020-01-01T00:00:00Z",
			body: "Rowan teaches piano.",
			taxonomies: labels("Rowan Voss", ["Ro"]),
		})
		const incoming = await capture("Ro also plays guitar.")
		const prior = await get(existing.id)
		await publishRevisions(
			engine,
			incoming,
			await Promise.all([legacy.id, existing.id].map(get)),
			plan([
				revision(
					subject,
					`${subject} played cello, teaches piano and also plays guitar.`,
					[legacy.id, existing.id],
					["Ro"],
				),
			]),
		)
		await finishConsolidation(engine)
		expect((await get(existing.id)).record.created_at).toBe(prior.record.created_at)
		expect((await get(legacy.id)).record.id).toBe(existing.id)
	},
)
