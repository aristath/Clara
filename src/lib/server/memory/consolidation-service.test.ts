import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import type { Settings } from "@clara/shared"
import * as users from "../core/users"
import * as settingsModule from "../core/settings"
import * as llm from "../integrations/llm"
import { markdownMemoryEngine } from "./markdown-config"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord, memoryText } from "./records"
import { readConsolidation, writeConsolidation } from "./consolidation-ledger"
import { MemoryConsolidator } from "./consolidation-service"
let server: Server,
	settings: Settings,
	requests: Record<string, unknown>[],
	priorities: (string | string[] | undefined)[],
	hold: boolean,
	holdAt: number | undefined,
	release: () => void,
	time: number,
	busy: boolean
let completion: "normal" | "empty" | "interrupted" | "length" | "malformed-review" | "discard" = "normal"
const workers: MemoryConsolidator[] = []
beforeEach(async () => {
	completion = "normal"
	requests = []
	priorities = []
	hold = false
	holdAt = undefined
	release = () => undefined
	time = new Date(2026, 9, 31, 1).getTime()
	busy = false
	server = createServer((req, res) => {
		let text = ""
		req.on("data", (bytes: Buffer) => {
			text += bytes.toString()
		})
		req.on("end", () => {
			const body = JSON.parse(text) as Record<string, unknown>
			if (req.url?.endsWith("/embeddings")) {
				const inputs = Array.isArray(body.input) ? body.input : [body.input]
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ data: inputs.map((_input, index) => ({ index, embedding: [1, 0] })) }))
				return
			}
			requests.push(body)
			priorities.push(req.headers["x-inference-priority"])
			const reply = () => {
				if (res.writableEnded || res.destroyed) return
				const system = (body.messages as { content: string }[])[0].content
				const reviewer = /You are \*\*(Melchior|Balthasar|Caspar)\*\*/.test(system)
				const aggregator = system.includes("You are the **MAGI aggregator**")
				const tool = (body.tools as { function: { name: string } }[] | undefined)?.[0]?.function.name
				if (reviewer || aggregator) {
					const content = reviewer
						? completion === "malformed-review"
							? "Incomplete vote"
							: "VOTE: approve\nREASONING: Complete and coherent."
						: null
					res.writeHead(200, { "content-type": "application/json" })
					res.end(
						JSON.stringify({
							choices: [
								{
									message: {
										content,
										...(tool
											? {
													tool_calls: [
														{
															id: "publish",
															type: "function",
															function: { name: tool, arguments: "{}" },
														},
													],
												}
											: {}),
									},
									finish_reason: tool ? "tool_calls" : "stop",
								},
							],
						}),
					)
					return
				}
				const payload = JSON.parse((body.messages as { content: string }[])[1].content) as {
					incoming: { id: string; text: string }
					memories?: { id: string; text: string; word_count: number }[]
					existing: { id: string; text: string }[]
					proposed?: unknown
				}
				const result = {
					discard: [] as { id: string; reason: string }[],
					memories: payload.memories
						? []
						: [
								{
									title: "Remembering Rowan’s dog",
									subject: "Rowan’s dog",
									aliases: [],
									replaces: (payload.existing ?? []).map((m) => m.id),
									text: "Rowan’s dog died around 2011; he is unsure and still misses him.",
									taxonomies: {
										memory_type: [{ type: "text", text: "event" }],
										topics: [{ type: "text", text: "loss" }],
									},
								},
							],
					needs_context: [],
				}
				if (completion === "discard") {
					result.memories = []
					result.discard = [
						{ id: payload.incoming.id, reason: "A transient activity log with no lasting substance." },
					]
				}
				res.writeHead(200, { "content-type": "application/json" })
				res.end(
					JSON.stringify({
						id: "revision",
						object: "chat.completion",
						choices: [
							{
								index: 0,
								message: {
									role: "assistant",
									content: completion === "empty" ? "" : null,
									...(completion !== "empty"
										? {
												tool_calls: [
													{
														id: "suggest",
														type: "function",
														function: {
															name: "suggest_memory",
															arguments: JSON.stringify({
																...result,
																rationale: "Retain the full account.",
															}),
														},
													},
												],
											}
										: {}),
								},
								finish_reason:
									completion === "interrupted"
										? null
										: completion === "length"
											? "length"
											: "tool_calls",
							},
						],
					}),
				)
			}
			if (hold || requests.length === holdAt) release = reply
			else reply()
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
	settings = {
		memoryEngine: "legacy",
		llmBaseUrl: url,
		llmApiKey: "local",
		defaultModel: "main-model",
		contextSize: 32768,
		workspace: "/tmp",
		mcpServers: [],
		memoryStore: {
			revisionPrompt: "Write reviewed person and topic accounts.",
			reviewPrompt: "Review all input contributions.",
			userId: "revision-worker",
			collectionName: crypto.randomUUID(),
			embeddingBaseUrl: url,
			embeddingModel: "test",
			embeddingDims: 2,
		},
	}
	vi.spyOn(users, "loadProfiles").mockResolvedValue([{ id: "revision-worker", label: "Synthetic" }])
	vi.spyOn(settingsModule, "loadSettings").mockImplementation(() => Promise.resolve(settings))
	vi.spyOn(llm, "fetchModelContextWindow").mockResolvedValue(32768)
})
afterEach(async () => {
	release()
	await Promise.all(workers.splice(0).map((w) => w.stop()))
	await (await import("../tools/jobs/service")).stopToolJobs()
	vi.restoreAllMocks()
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
})
function worker(idleMs = 300000) {
	const w = new MemoryConsolidator(
		() => busy,
		() => time,
		idleMs,
	)
	workers.push(w)
	return w
}
// Drive the actual night timer after the intended request is admitted. Process
// startup and fixture speed must not decide which saved step is interrupted.
async function stopAtMorning(worker: MemoryConsolidator, count: number) {
	const schedule = globalThis.setTimeout
	let expire: (() => void) | undefined
	const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
		const values: unknown[] = args
		if (delay === 500 && !expire) {
			expire = () => callback(...values)
			return schedule(callback, 60000, ...values)
		}
		return schedule(callback, delay, ...values)
	})
	const pending = worker.tick()
	try {
		await vi.waitFor(() => expect(requests).toHaveLength(count), { timeout: 5000 })
		expect(expire).toBeTypeOf("function")
		time = new Date(2026, 9, 31, 6).getTime()
		expire!()
		await pending
	} finally {
		expire?.()
		timer.mockRestore()
	}
}
async function seed() {
	return users.runWithUserContext("revision-worker", async () => {
		const e = markdownMemoryEngine(settings),
			old = new MarkdownMemoryEngine(e.root)
		const existing = await createMemoryRecord(old, { body: "Rowan’s dog died." })
		const incoming = await createMemoryRecord(
			e,
			{ body: "Rowan’s dog died around 2011; he is unsure and still misses him." },
			{},
		)
		return { e, existing, incoming }
	})
}
it("waits five idle minutes, then submits to isolated MAGI reviewers and publishes with scoped tools", async () => {
	const { e, existing } = await seed(),
		w = worker()
	time += 299999
	await w.tick()
	expect(requests).toHaveLength(0)
	time++
	await w.tick()
	expect(requests).toHaveLength(5)
	expect(priorities).toEqual(Array(5).fill("normal"))
	expect(readConsolidation(e.root).pending).toEqual({})
	expect(readConsolidation(e.root).receipt?.ids).toEqual([existing.id])
	expect(memoryText((await e.run("get", { id: existing.id })).record)).toContain("around 2011")
	for (const request of requests) {
		expect(request.messages).toHaveLength(2)
		expect(request.reasoning_effort).toBe("xhigh")
		expect(request.stream).toBe(false)
		expect(JSON.stringify(request.messages)).not.toContain("CONTEXT.md")
	}
	expect(requests[0].tools).toMatchObject([{ function: { name: "suggest_memory" } }])
	for (const request of requests.slice(1, 4)) expect(request.tools).toBeUndefined()
	expect(requests[4].tools).toMatchObject([{ function: { name: "memory_publish" } }])
}, 30_000)
it("finishes an admitted submission when foreground activity arrives, then waits before the next memory", async () => {
	const { e } = await seed(),
		w = worker()
	hold = true
	time += 300000
	const running = w.tick()
	await vi.waitFor(() => expect(requests).toHaveLength(1))
	busy = true
	hold = false
	release()
	await running
	expect(readConsolidation(e.root).pending).toEqual({})
	expect(requests).toHaveLength(5)
	busy = false
	await w.tick()
	time += 299999
	await w.tick()
	expect(requests).toHaveLength(5)
	time++
	await w.tick()
	expect(requests).toHaveLength(10)
})
it("aborts held inference on shutdown and leaves its capture pending for a restarted worker", async () => {
	const { e, incoming } = await seed(),
		w = worker(0)
	hold = true
	const running = w.tick()
	await vi.waitFor(() => expect(requests).toHaveLength(1))
	await w.stop()
	await running
	expect(readConsolidation(e.root).pending[incoming.id]).toBeDefined()
	expect(memoryText((await e.run("get", { id: incoming.id })).record)).toContain("still misses")
	release()
	hold = false
	time += 60000
	await worker(0).tick(time)
	expect(readConsolidation(e.root).pending).toEqual({})
})

it.each(["empty", "interrupted", "length"] as const)(
	"keeps %s model replies pending without publishing or starting review",
	async (reply) => {
		const { e, existing, incoming } = await seed()
		completion = reply
		await worker(0).tick()
		expect(requests).toHaveLength(1)
		expect(readConsolidation(e.root).pending[incoming.id]).toBeDefined()
		expect(memoryText((await e.run("get", { id: existing.id })).record)).toBe("Rowan’s dog died.")
		expect(memoryText((await e.run("get", { id: incoming.id })).record)).toContain("still misses")
	},
)

it("retries incomplete votes after cooldown without redrafting or duplicating publication", async () => {
	const { e, existing, incoming } = await seed(),
		w = worker(0)
	const before = await e.run("get", { id: existing.id })
	completion = "malformed-review"
	await w.tick()
	expect(requests).toHaveLength(4)
	expect(readConsolidation(e.root).pending[incoming.id].retryAt).toBe(time + 60000)
	expect((await e.run("get", { id: existing.id })).hash).toBe(before.hash)
	completion = "normal"
	time += 59999
	await w.tick()
	expect(requests).toHaveLength(4)
	time++
	await w.tick()
	expect(requests).toHaveLength(8)
	expect(readConsolidation(e.root).pending[incoming.id]).toBeUndefined()
	expect(memoryText((await e.run("get", { id: existing.id })).record)).toContain("around 2011")
	expect(requests.filter((r) => String(JSON.stringify(r.tools)).includes("suggest_memory"))).toHaveLength(1)
}, 15000)

it("organizes existing accounts through all four isolated MAGI requests with normal priority", async () => {
	const engine = markdownMemoryEngine(settings)
	await new MarkdownMemoryEngine(engine.root).run("create", { body: "A coherent garden memory." })
	const w = worker(0)
	await w.tick()
	expect(requests).toHaveLength(5)
	const first: unknown = JSON.parse((requests[0].messages as { content: string }[])[1].content)
	expect(first).toMatchObject({ memories: [{ word_count: 4 }] })
	expect(first).not.toHaveProperty("incoming")
	const review = (requests[1].messages as { content: string }[])[1].content
	expect(review).toContain('"proposed":{"memories":[],"discard":[],"needs_context":[]}')
	for (const request of requests.slice(1, 4)) {
		expect(request.messages).toHaveLength(2)
		expect(request.tools).toBeUndefined()
	}
	expect(requests[4].tools).toMatchObject([{ function: { name: "memory_publish" } }])
	expect(priorities).toEqual(Array(5).fill("normal"))
	await w.tick()
	expect(requests).toHaveLength(5)
}, 15000)

it("defers a failed organizer anchor while continuing with other memories", async () => {
	const engine = markdownMemoryEngine(settings),
		old = new MarkdownMemoryEngine(engine.root)
	const larger = await old.run("create", { body: "A longer coherent memory about the garden." })
	const smaller = await old.run("create", { body: "Garlic planting." })
	const w = worker(0)
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	completion = "malformed-review"
	await w.tick()
	expect(requests).toHaveLength(4)
	expect(readConsolidation(engine.root).organized?.[larger.id]).toBeUndefined()
	completion = "normal"
	await w.tick()
	expect(requests).toHaveLength(9)
	expect(readConsolidation(engine.root).organized?.[smaller.id]).toBeTruthy()
	await w.tick()
	expect(requests).toHaveLength(9)
	expect(warn).toHaveBeenCalled()
}, 15000)

it.each([0, 6, 12, 23])("does not organize existing memories at %s:00 local time", async (hour) => {
	time = new Date(2026, 9, 31, hour).getTime()
	const engine = markdownMemoryEngine(settings)
	const source = await new MarkdownMemoryEngine(engine.root).run("create", { body: "Garden history." })
	await worker(0).tick()
	expect(requests).toHaveLength(0)
	expect(readConsolidation(engine.root).organized?.[source.id]).toBeUndefined()
})

it.each([0, 6, 12, 23])("saves incoming memories at %s:00 but leaves processing queued until 01:00", async (hour) => {
	time = new Date(2026, 9, 31, hour).getTime()
	const { e, incoming } = await seed()
	const before = await e.run("get", { id: incoming.id })
	const w = worker(0)
	await w.tick()
	expect(requests).toHaveLength(0)
	expect((await e.run("get", { id: incoming.id })).hash).toBe(before.hash)
	expect(readConsolidation(e.root).pending[incoming.id]).toBeDefined()
	time = new Date(2026, 10, 1, 1).getTime()
	await w.tick()
	expect(requests).toHaveLength(5)
	expect(readConsolidation(e.root).pending).toEqual({})
})

it("finishes durable publication recovery outside the window without starting inference", async () => {
	time = new Date(2026, 9, 31, 12).getTime()
	const { e, existing, incoming } = await seed()
	const source = await e.run("get", { id: incoming.id })
	const untouched = await e.run("get", { id: existing.id })
	const ledger = readConsolidation(e.root)
	ledger.transaction = { writes: [], retire: [{ id: incoming.id, hash: source.hash }] }
	writeConsolidation(e.root, ledger)
	await worker(0).tick()
	expect(requests).toHaveLength(0)
	expect(readConsolidation(e.root).transaction).toBeUndefined()
	expect(readConsolidation(e.root).pending).toEqual({})
	await expect(e.run("get", { id: incoming.id })).rejects.toMatchObject({ code: "not_found" })
	expect((await e.run("get", { id: existing.id })).hash).toBe(untouched.hash)
})

it.each([1, 3])(
	"stops incoming processing at request %s at 06:00 and resumes its saved progress next night",
	async (heldRequest) => {
		time = new Date(2026, 9, 31, 5, 59, 59, 500).getTime()
		const { e, existing, incoming } = await seed()
		const before = await e.run("get", { id: incoming.id })
		const w = worker(0)
		holdAt = heldRequest
		await stopAtMorning(w, heldRequest)
		expect(requests).toHaveLength(heldRequest)
		expect(readConsolidation(e.root).pending[incoming.id]).toBeDefined()
		expect((await e.run("get", { id: incoming.id })).hash).toBe(before.hash)
		time = new Date(2026, 9, 31, 6).getTime()
		holdAt = undefined
		release()
		await w.tick()
		expect(requests).toHaveLength(heldRequest)
		time = new Date(2026, 10, 1, 1).getTime()
		await w.tick()
		expect(requests).toHaveLength(6)
		expect(readConsolidation(e.root).pending).toEqual({})
		expect(readConsolidation(e.root).receipt?.ids).toEqual([existing.id])
	},
	15000,
)

it("stops held organization inference at 06:00, preserves its source, and resumes next night", async () => {
	time = new Date(2026, 9, 31, 5, 59, 59, 500).getTime()
	const engine = markdownMemoryEngine(settings)
	const source = await new MarkdownMemoryEngine(engine.root).run("create", { body: "Garden history." })
	const before = await engine.run("get", { id: source.id })
	const w = worker(0)
	hold = true
	await stopAtMorning(w, 1)
	expect(requests).toHaveLength(1)
	expect(readConsolidation(engine.root).organized?.[source.id]).toBeUndefined()
	expect((await engine.run("get", { id: source.id })).hash).toBe(before.hash)
	time = new Date(2026, 9, 31, 6).getTime()
	hold = false
	release()
	await w.tick()
	expect(requests).toHaveLength(1)
	time = new Date(2026, 10, 1, 1).getTime()
	await w.tick()
	expect(requests).toHaveLength(6)
	expect(readConsolidation(engine.root).organized?.[source.id]).toBeTruthy()
}, 15000)

it("publishes a discard-only incoming proposal only after independent MAGI approval", async () => {
	completion = "discard"
	const e = markdownMemoryEngine(settings)
	const incoming = await users.runWithUserContext("revision-worker", () =>
		createMemoryRecord(e, { body: "A transient activity log." }),
	)
	await worker(0).tick()
	expect(requests).toHaveLength(5)
	expect(readConsolidation(e.root).pending).toEqual({})
	expect(readConsolidation(e.root).receipt?.ids).toEqual([])
	await expect(e.run("get", { id: incoming.id })).rejects.toMatchObject({ code: "not_found" })
	for (const request of requests.slice(1, 4)) {
		const material = (request.messages as { content: string }[])[1].content
		expect(material).toContain('"discard":[{"id":"' + incoming.id + '"')
		expect(material).toContain("Do not discard Aristeidis’s personal history")
	}
})
