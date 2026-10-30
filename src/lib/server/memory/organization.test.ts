import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import type { Settings } from "@clara/shared"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord, memoryText } from "./records"
import { originalAccounts } from "./user-history"
import * as config from "./markdown-config"
import * as llm from "../integrations/llm"
import * as model from "./model"
import { runMagiJob } from "../tools/workflows/runtime"
import {
	memoryOrganizer,
	OrganizationRejected,
	applyMemoryOrganization,
	organizationCandidates,
	prepareMemoryOrganization,
	processMemoryOrganization,
	type OrganizationRequest,
} from "./organization"
import { finishConsolidation, readConsolidation } from "./consolidation-ledger"
import type { MemoryRevision, RevisionPlan } from "./revision-model"

vi.mock("../tools/workflows/runtime", () => ({ runMagiJob: vi.fn() }))

let root: string, server: Server, engine: MarkdownMemoryEngine, settings: Settings
let embedded: string[], embeddingFails: boolean
const plan = (memories: MemoryRevision[] = []): RevisionPlan => ({ memories, needs_context: [] })
const revision = (title: string, text: string, replaces: string[]): MemoryRevision => ({
	title,
	text,
	subject: title,
	aliases: [],
	replaces,
	taxonomies: { memory_type: [{ type: "text", text: "reference" }], topics: [{ type: "text", text: "garden" }] },
})
const seed = async (text: string, title = text.slice(0, 80), original?: string) => {
	const saved = await createMemoryRecord(
		engine,
		{ body: text, title },
		original ? { original_account: original } : undefined,
	)
	return engine.run("get", { id: saved.id })
}

beforeEach(async () => {
	vi.mocked(runMagiJob).mockReset().mockResolvedValue("CONSENSUS: approve\nTALLY: 3/3")
	root = mkdtempSync(join(tmpdir(), "clara-organization-"))
	embedded = []
	embeddingFails = false
	server = createServer((req, res) => {
		let bytes = ""
		req.on("data", (b) => {
			bytes += String(b)
		})
		req.on("end", () => {
			if (embeddingFails) {
				res.writeHead(503)
				res.end("{}")
				return
			}
			const { input } = JSON.parse(bytes) as { input: string[] }
			embedded.push(...input)
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }))
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
	settings = {
		llmBaseUrl: url,
		llmApiKey: "local",
		defaultModel: "test",
		contextSize: 32768,
		workspace: "/tmp",
		mcpServers: [],
		memoryStore: { embeddingBaseUrl: url },
	}
	engine = new MarkdownMemoryEngine(root, { baseUrl: url, model: "test", dimensions: 2 })
	vi.spyOn(config, "markdownMemoryEngine").mockReturnValue(engine)
	vi.spyOn(llm, "fetchModelContextWindow").mockResolvedValue(32768)
})
afterEach(async () => {
	vi.restoreAllMocks()
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
	rmSync(root, { recursive: true, force: true })
})

it("retrieves by the full memory text, with no subject or sentence expansion", async () => {
	const a = await seed("The garden has trees. Garlic goes in this autumn."),
		b = await seed("Garlic notes")
	const run = vi.spyOn(engine, "run")
	expect((await organizationCandidates(engine, a, 8)).map((d) => d.record.id)).toEqual([b.record.id])
	expect(run.mock.calls.filter(([command]) => command === "search-many")).toHaveLength(1)
	expect(run.mock.calls.find(([command]) => command === "search-many")?.[1]).toMatchObject({
		queries: [{ text: memoryText(a.record), mode: "semantic", limit: 8 }],
	})
})

it("reviews a two-to-four split, preserves originals once and leaves irrelevant candidates untouched", async () => {
	const a = await seed("My fig thrives. I want garlic.", "Garden", "I planted the fig myself."),
		b = await seed("I painted the garden. I felt proud.", "Painting"),
		unrelated = await seed("My guitar has six strings.", "Guitar")
	const proposed = plan([
		revision("The fig", "My fig thrives.", [a.record.id]),
		revision("Planting garlic", "I want garlic.", [a.record.id]),
		revision("Painting the garden", "I painted the garden.", [b.record.id]),
		revision("Pride in the garden", "I felt proud.", [b.record.id]),
	])
	const request = vi.fn<OrganizationRequest>().mockResolvedValue(proposed)
	const proposal = await prepareMemoryOrganization(settings, a.record.id, { request })
	expect(request).toHaveBeenCalledTimes(2)
	expect(request.mock.calls[1][1]).toEqual(proposed)
	expect(proposal.input.memories.find((m) => m.id === a.record.id)?.word_count).toBe(6)
	expect((await engine.run("query", {})).total).toBe(3)
	await applyMemoryOrganization(settings, proposal)
	await finishConsolidation(engine)
	const page = await engine.run("query", { limit: 100 })
	expect(page.total).toBe(5)
	expect((await engine.run("get", { id: unrelated.record.id })).hash).toBe(unrelated.hash)
	const { items } = await engine.run("get-many", { ids: page.items.map((m) => m.id) })
	expect(items.flatMap((d) => originalAccounts(d.record.body ?? "", d.record.sources)).map((a) => a.text)).toEqual([
		"I planted the fig myself.",
	])
	expect(readConsolidation(root).pending).toEqual({})
	expect(items.map((d) => memoryText(d.record)).join(" ")).toContain("I felt proud.")
})

it("reviews no-change decisions and does not repeatedly revisit unchanged memories", async () => {
	const a = await seed("One coherent memory")
	const request = vi.fn<OrganizationRequest>().mockResolvedValue(plan())
	expect(await processMemoryOrganization(settings, undefined, request)).toBe(true)
	expect(request).toHaveBeenCalledTimes(2)
	expect((await engine.run("get", { id: a.record.id })).hash).toBe(a.hash)
	expect(await processMemoryOrganization(settings, undefined, request)).toBe(false)
	expect(request).toHaveBeenCalledTimes(2)
	await engine.run("patch", { id: a.record.id, expected_hash: a.hash, changes: { body: "A changed memory" } })
	expect(await processMemoryOrganization(settings, undefined, request)).toBe(true)
	expect(request).toHaveBeenCalledTimes(4)
})

it("accepts a reviewed coherent account over the soft target without truncation", async () => {
	const text = Array.from({ length: 620 }, (_, i) => `word${i}`).join(" ")
	const a = await seed(text)
	const request = vi.fn<OrganizationRequest>().mockResolvedValue(plan([revision("Long story", text, [a.record.id])]))
	const proposal = await prepareMemoryOrganization(settings, a.record.id, { request })
	expect(proposal.input).toMatchObject({ target_words: 500, memories: [{ word_count: 620 }] })
	await applyMemoryOrganization(settings, proposal)
	await finishConsolidation(engine)
	expect(memoryText((await engine.run("get", { id: a.record.id })).record)).toBe(text)
})

it("rejects a stale proposal before touching any memory", async () => {
	const a = await seed("Garden and garlic"),
		b = await seed("Related garden note")
	const request: OrganizationRequest = () =>
		Promise.resolve(plan([revision("Garden", "Garden and garlic", [a.record.id])]))
	const proposal = await prepareMemoryOrganization(settings, a.record.id, { request })
	await engine.run("patch", { id: b.record.id, expected_hash: b.hash, changes: { body: "Concurrent edit" } })
	await expect(applyMemoryOrganization(settings, proposal)).rejects.toThrow("changed")
	expect((await engine.run("get", { id: a.record.id })).hash).toBe(a.hash)
	expect(readConsolidation(root).transaction).toBeUndefined()
})

it("retains all records on a failed review and resumes a paused review without redrafting", async () => {
	const a = await seed("Garden and garlic")
	const cache = {}
	const draft = plan([revision("Garden", "Garden and garlic", [a.record.id])])
	const request = vi
		.fn<OrganizationRequest>()
		.mockResolvedValueOnce(draft)
		.mockRejectedValueOnce(new Error("Interrupted review"))
	await expect(prepareMemoryOrganization(settings, a.record.id, { request, cache })).rejects.toThrow(
		"Interrupted review",
	)
	expect((await engine.run("get", { id: a.record.id })).hash).toBe(a.hash)
	request.mockResolvedValue(draft)
	await prepareMemoryOrganization(settings, a.record.id, { request, cache })
	expect(request).toHaveBeenCalledTimes(3)
	expect(request.mock.calls[2][1]).toEqual(draft)
})

it("finishes embedding recovery before marking reviewed records complete", async () => {
	const a = await seed("Garden and garlic")
	const request: OrganizationRequest = () =>
		Promise.resolve(plan([revision("Garden", "I grew the garden and garlic.", [a.record.id])]))
	const proposal = await prepareMemoryOrganization(settings, a.record.id, { request })
	await applyMemoryOrganization(settings, proposal)
	embeddingFails = true
	await expect(finishConsolidation(engine)).rejects.toThrow()
	expect(readConsolidation(root).organized?.[a.record.id]).toBeUndefined()
	expect(readConsolidation(root).transaction?.published).toBe(true)
	embeddingFails = false
	await finishConsolidation(engine)
	expect(readConsolidation(root).transaction).toBeUndefined()
	expect(readConsolidation(root).organized?.[a.record.id]).toBeTruthy()
})

it("does not turn unavailable semantic search into a reviewed no-change decision", async () => {
	const a = await seed("Garden"),
		b = await seed("Garlic")
	embeddingFails = true
	const request = vi.fn<OrganizationRequest>()
	await expect(prepareMemoryOrganization(settings, a.record.id, { request })).rejects.toThrow()
	expect(request).not.toHaveBeenCalled()
	expect((await engine.run("get", { id: b.record.id })).hash).toBe(b.hash)
	expect(readConsolidation(root).organized).toBeUndefined()
})

it("recovers an interrupted multi-record publication without repeating the model calls", async () => {
	const a = await seed("I grew figs and planted garlic."),
		b = await seed("I love painting the garden.")
	const reviewed = plan([
		revision("Figs", "I grew figs.", [a.record.id]),
		revision("Garlic", "I planted garlic.", [a.record.id]),
		revision("Garden art", "I love painting the garden.", [b.record.id]),
	])
	const request = vi.fn<OrganizationRequest>().mockResolvedValue(reviewed)
	const proposal = await prepareMemoryOrganization(settings, a.record.id, { request })
	const original = engine.raw.bind(engine)
	let writes = 0
	const failure = vi.spyOn(engine, "raw").mockImplementation(async (command, input, options) => {
		if ((command === "create" || command === "update") && ++writes === 2) throw new Error("Interrupted write")
		return original(command, input, options)
	})
	await expect(applyMemoryOrganization(settings, proposal)).rejects.toThrow("Interrupted write")
	expect(readConsolidation(root).transaction).toBeTruthy()
	failure.mockRestore()
	await finishConsolidation(engine)
	expect(readConsolidation(root).transaction).toBeUndefined()
	expect((await engine.run("query", {})).total).toBe(3)
	expect(request).toHaveBeenCalledTimes(2)
	expect(readConsolidation(root).organized?.[a.record.id]).toBeTruthy()
})

it("can retire duplicates within the group while leaving the anchor untouched", async () => {
	const anchor = await seed("A separate memory about music."),
		a = await seed("I love my garden."),
		b = await seed("I love my garden.")
	const request: OrganizationRequest = () =>
		Promise.resolve(plan([revision("My garden", "I love my garden.", [a.record.id, b.record.id])]))
	const proposal = await prepareMemoryOrganization(settings, anchor.record.id, { request })
	await applyMemoryOrganization(settings, proposal)
	await finishConsolidation(engine)
	expect((await engine.run("query", {})).total).toBe(2)
	expect((await engine.run("get", { id: anchor.record.id })).hash).toBe(anchor.hash)
	const first = await engine.run("get", { id: a.record.id }),
		second = await engine.run("get", { id: b.record.id })
	expect(first.record.id).toBe(second.record.id)
	expect(memoryText(first.record)).toBe("I love my garden.")
})

it("tells the model when requested context found no additional memories", async () => {
	const a = await seed("One coherent garden account.")
	const request = vi
		.fn<OrganizationRequest>()
		.mockResolvedValueOnce({ memories: [], needs_context: ["missing story"] })
		.mockResolvedValue(plan())
	const proposal = await prepareMemoryOrganization(settings, a.record.id, { request })
	expect(request).toHaveBeenCalledTimes(3)
	expect(request.mock.calls[1][0].searched).toEqual(["missing story"])
	expect(request.mock.calls[2][1]).toEqual(plan())
	expect(proposal.reviewed.memories).toEqual([])
})

it("sends complete sources, metadata, counts and the exact proposal to MAGI", async () => {
	const source = await seed("I think the roses are Rosa canina.")
	const incoming = {
		anchor: source.record.id,
		target_words: 500,
		searched: [],
		memories: [
			{
				id: source.record.id,
				text: memoryText(source.record),
				word_count: 7,
				taxonomies: { uncertainty: [{ type: "text" as const, text: "The identification is uncertain." }] },
			},
		],
	}
	const proposed = plan([revision("Roses", "I think the roses are Rosa canina.", [source.record.id])])
	const request = memoryOrganizer(settings)
	expect(await request(incoming, proposed)).toBe(proposed)
	const [prompt, options] = vi.mocked(runMagiJob).mock.calls[0]
	expect(prompt).toContain(JSON.stringify(incoming.memories))
	expect(prompt).toContain(JSON.stringify(proposed))
	expect(prompt).toContain('"proposed_word_counts"')
	expect(options?.reasoningEffort).toBe("xhigh")
})
it("keeps rejected sources intact and sends MAGI feedback to a fresh writer proposal", async () => {
	const source = await seed("My fig thrives. I planted garlic.")
	const bad = plan([revision("Garden", "My fig thrives.", [source.record.id])])
	const repaired = plan([revision("Garden", "My fig thrives. I planted garlic.", [source.record.id])])
	const writer = vi
		.spyOn(model, "memoryCompletion")
		.mockResolvedValueOnce(JSON.stringify(bad))
		.mockResolvedValueOnce(JSON.stringify(repaired))
	const verdict = "CONSENSUS: reject\nTALLY: 0/3\nMELCHIOR: reject — Garlic planting was lost."
	vi.mocked(runMagiJob).mockResolvedValueOnce(verdict).mockResolvedValueOnce("CONSENSUS: approve\nTALLY: 3/3")
	const cache = {}
	const request: OrganizationRequest = (input, proposed, signal, window) =>
		memoryOrganizer(settings)(input, proposed, signal, window)
	await expect(prepareMemoryOrganization(settings, source.record.id, { cache, request })).rejects.toBeInstanceOf(
		OrganizationRejected,
	)
	expect((await engine.run("get", { id: source.record.id })).hash).toBe(source.hash)
	expect(readConsolidation(root).transaction).toBeUndefined()
	const approved = await prepareMemoryOrganization(settings, source.record.id, { cache, request })
	expect(writer).toHaveBeenCalledTimes(2)
	expect(JSON.parse(writer.mock.calls[1][2])).toHaveProperty("feedback", verdict)
	expect(approved.reviewed).toBe(approved.draft)
	await applyMemoryOrganization(settings, approved)
	await finishConsolidation(engine)
	expect(memoryText((await engine.run("get", { id: source.record.id })).record)).toBe(
		"My fig thrives. I planted garlic.",
	)
})
it("reuses the writer's completed draft after a MAGI infrastructure failure", async () => {
	const source = await seed("One coherent memory.")
	const draft = plan([revision("Story", "One coherent memory.", [source.record.id])])
	const writer = vi.spyOn(model, "memoryCompletion").mockResolvedValue(JSON.stringify(draft))
	vi.mocked(runMagiJob).mockRejectedValueOnce(new Error("Model unavailable"))
	const cache = {}
	const request: OrganizationRequest = (input, proposed, signal, window) =>
		memoryOrganizer(settings)(input, proposed, signal, window)
	await expect(prepareMemoryOrganization(settings, source.record.id, { cache, request })).rejects.toThrow(
		"Model unavailable",
	)
	await prepareMemoryOrganization(settings, source.record.id, { cache, request })
	expect(writer).toHaveBeenCalledOnce()
	expect(runMagiJob).toHaveBeenCalledTimes(2)
	expect((await engine.run("get", { id: source.record.id })).hash).toBe(source.hash)
})
it("submits a no-change proposal to MAGI before marking the memory reviewed", async () => {
	const source = await seed("One coherent memory.")
	vi.spyOn(model, "memoryCompletion").mockResolvedValue(JSON.stringify(plan()))
	await processMemoryOrganization(settings, undefined, (input, proposed, signal, window) =>
		memoryOrganizer(settings)(input, proposed, signal, window),
	)
	expect(runMagiJob).toHaveBeenCalledOnce()
	expect((await engine.run("get", { id: source.record.id })).hash).toBe(source.hash)
	expect(readConsolidation(root).organized?.[source.record.id]).toBeTruthy()
})
it("does not publish a rewritten review that was never proposed to MAGI", async () => {
	const source = await seed("The original story.")
	const request = vi
		.fn<OrganizationRequest>()
		.mockResolvedValueOnce(plan([revision("Story", "The original story.", [source.record.id])]))
		.mockResolvedValueOnce(plan([revision("Story", "Different story.", [source.record.id])]))
	await expect(prepareMemoryOrganization(settings, source.record.id, { request })).rejects.toThrow("Review changed")
	expect((await engine.run("get", { id: source.record.id })).hash).toBe(source.hash)
})

it("reuses an approved proposal after a publication pause and invalidates it when a source changes", async () => {
	const source = await seed("One coherent memory.")
	const draft = plan([revision("Story", "One coherent memory.", [source.record.id])])
	const writer = vi.spyOn(model, "memoryCompletion").mockResolvedValue(JSON.stringify(draft))
	const cache = {}
	const request: OrganizationRequest = (input, proposed, signal, window) =>
		memoryOrganizer(settings)(input, proposed, signal, window)
	await prepareMemoryOrganization(settings, source.record.id, { cache, request })
	await prepareMemoryOrganization(settings, source.record.id, { cache, request })
	expect(runMagiJob).toHaveBeenCalledOnce()
	expect(writer).toHaveBeenCalledOnce()
	await engine.run("patch", {
		id: source.record.id,
		expected_hash: source.hash,
		changes: { body: "A changed memory." },
	})
	await prepareMemoryOrganization(settings, source.record.id, { cache, request })
	expect(runMagiJob).toHaveBeenCalledTimes(2)
	expect(writer).toHaveBeenCalledTimes(2)
})

it("resumes MAGI's interrupted publication and acknowledges its receipt without duplicate writes", async () => {
	const source = await seed("My fig thrives. I planted garlic.")
	const proposed = plan([
		revision("The fig", "My fig thrives.", [source.record.id]),
		revision("Garlic", "I planted garlic.", [source.record.id]),
	])
	const { reviewedMemoryPublisher } = await import("./revision-publication")
	const publish = reviewedMemoryPublisher(engine, source, [source], true)
	embeddingFails = true
	await expect(publish(proposed)).rejects.toThrow()
	expect(readConsolidation(root).transaction?.published).toBe(true)
	expect(readConsolidation(root).receipt).toBeUndefined()
	embeddingFails = false
	const receipt = await publish(proposed)
	expect(receipt.ids).toHaveLength(2)
	expect(readConsolidation(root).transaction).toBeUndefined()
	const before = await engine.run("get-many", { ids: receipt.ids })
	const embeds = embedded.length
	expect(await publish(proposed)).toEqual(receipt)
	expect(await engine.run("get-many", { ids: receipt.ids })).toEqual(before)
	expect(embedded).toHaveLength(embeds)
	expect((await engine.run("query", {})).total).toBe(2)
})
