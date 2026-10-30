import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import type { Settings } from "@clara/shared"
import * as users from "../core/users"
import * as settingsModule from "../core/settings"
import * as llm from "../integrations/llm"
import { markdownMemoryEngine } from "./markdown-config"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord, memoryText } from "./records"
import { readConsolidation } from "./consolidation-ledger"
import { MemoryConsolidator } from "./consolidation-service"
let server: Server,
	settings: Settings,
	requests: Record<string, unknown>[],
	priorities: (string | string[] | undefined)[],
	hold: boolean,
	release: () => void,
	time: number,
	busy: boolean
let completion: "normal" | "empty" | "interrupted" | "length" | "malformed-review" = "normal"
const workers: MemoryConsolidator[] = []
beforeEach(async () => {
	completion = "normal"
	requests = []
	priorities = []
	hold = false
	release = () => undefined
	time = 0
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
				const payload = JSON.parse((body.messages as { content: string }[])[1].content) as {
					incoming: { text: string }
					existing: { id: string; text: string }[]
					proposed?: unknown
				}
				const result = {
					memories: [
						{
							title: "Remembering Rowan’s dog",
							subject: "Rowan’s dog",
							aliases: [],
							replaces: payload.existing.map((m) => m.id),
							text: "Rowan’s dog died around 2011; he is unsure and still misses him.",
							taxonomies: {
								memory_type: [{ type: "text", text: "event" }],
								topics: [{ type: "text", text: "loss" }],
							},
						},
					],
					needs_context: [],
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
									content:
										completion === "empty"
											? ""
											: completion === "malformed-review" && payload.proposed
												? '{"memories":[{\n' + JSON.stringify(result)
												: JSON.stringify(result),
								},
								finish_reason:
									completion === "interrupted" ? null : completion === "length" ? "length" : "stop",
							},
						],
					}),
				)
			}
			if (hold) release = reply
			else reply()
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
	settings = {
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
async function seed() {
	return users.runWithUserContext("revision-worker", async () => {
		const e = markdownMemoryEngine(settings),
			old = new MarkdownMemoryEngine(e.root)
		const existing = await createMemoryRecord(old, { body: "Rowan’s dog died." })
		const incoming = await createMemoryRecord(
			e,
			{ body: "Rowan’s dog died around 2011; he is unsure and still misses him." },
			{ original_account: "Around 2011. I still miss him." },
		)
		return { e, existing, incoming }
	})
}
it("acknowledges captures immediately, waits five idle minutes, and uses two isolated xhigh requests", async () => {
	const { e, existing, incoming } = await seed(),
		w = worker()
	expect(memoryText((await e.run("get", { id: incoming.id })).record)).toContain("still misses")
	time = 299999
	await w.tick()
	expect(requests).toHaveLength(0)
	time = 300000
	await w.tick()
	expect(requests).toHaveLength(2)
	expect(priorities).toEqual(["normal", "normal"])
	expect(readConsolidation(e.root).pending).toEqual({})
	expect(memoryText((await e.run("get", { id: existing.id })).record)).toContain("around 2011")
	for (const [index, request] of requests.entries()) {
		expect(request.model).toBe("main-model")
		expect(request.reasoning_effort).toBe("xhigh")
		expect(request.stream).toBe(false)
		expect(request).not.toHaveProperty("stream_options")
		expect(request).not.toHaveProperty("temperature")
		expect(request.response_format).toMatchObject({
			type: "json_schema",
			json_schema: { name: "memory_revision", strict: true },
		})
		expect(request.response_format).toMatchObject({
			json_schema: {
				schema: {
					properties: {
						memories: {
							items: {
								properties: {
									aliases: { type: "array", items: { type: "string" } },
									replaces: { items: { enum: [existing.id] } },
								},
							},
						},
					},
				},
			},
		})

		expect(request.tools).toBeUndefined()
		const messages = request.messages as { role: string; content: string }[]
		expect(messages).toHaveLength(2)
		expect(messages[0].content).toBe(
			index ? settings.memoryStore!.reviewPrompt : settings.memoryStore!.revisionPrompt,
		)
		expect(messages[1].content).not.toContain("SOUL")
		expect(messages[1].content).not.toContain("CONTEXT.md")
		expect(JSON.parse(messages[1].content) as object).toHaveProperty("incoming")
		expect((JSON.parse(messages[1].content) as { output_schema: unknown }).output_schema).toEqual(
			(request.response_format as { json_schema: { schema: unknown } }).json_schema.schema,
		)
		if (index) expect(JSON.parse(messages[1].content) as object).toHaveProperty("proposed")
	}
})
it("finishes a request after foreground activity, retains its volatile draft and waits before review", async () => {
	const { e, existing, incoming } = await seed(),
		w = worker()
	hold = true
	time = 300000
	const running = w.tick()
	await vi.waitFor(() => expect(requests).toHaveLength(1))
	busy = true
	settings.memoryStore!.reviewPrompt = "A newly edited review prompt."
	release()
	hold = false
	await running
	expect((await e.run("get", { id: existing.id })).record.body).toBe("Rowan’s dog died.")
	expect(readConsolidation(e.root).pending[incoming.id]).toBeDefined()
	expect(requests).toHaveLength(1)
	busy = false
	await w.tick()
	time += 299999
	await w.tick()
	expect(requests).toHaveLength(1)
	time++
	await w.tick()
	// A changed review prompt invalidates the cached draft deliberately.
	expect(requests).toHaveLength(3)
	expect((requests[2].messages as { content: string }[])[0].content).toBe("A newly edited review prompt.")
	expect(readConsolidation(e.root).pending).toEqual({})
})
it("reuses a finished draft when only foreground activity interrupted the workflow", async () => {
	const { e, incoming } = await seed(),
		w = worker()
	hold = true
	time = 300000
	const running = w.tick()
	await vi.waitFor(() => expect(requests).toHaveLength(1))
	busy = true
	release()
	hold = false
	await running
	busy = false
	await w.tick()
	time += 300000
	await w.tick()
	expect(requests).toHaveLength(2)
	expect(readConsolidation(e.root).pending[incoming.id]).toBeUndefined()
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
it("bounds each held model request by ten minutes and defers timed out work without losing it", async () => {
	const original = AbortSignal.timeout.bind(AbortSignal),
		durations: number[] = []
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		durations.push(ms)
		return original(ms === 600000 ? 50 : ms)
	})
	const { e, incoming, existing } = await seed()
	hold = true
	await worker(0).tick()
	expect(durations).toContain(600000)
	expect(readConsolidation(e.root).pending[incoming.id].retryAt).toBeGreaterThan(0)
	expect((await e.run("get", { id: existing.id })).record.body).toBe("Rowan’s dog died.")
	expect((await e.run("get", { id: incoming.id })).record.body).toContain("still misses")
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

it("automatically retries a failed review after cooldown, reusing its completed draft and publishing once", async () => {
	const { e, existing, incoming } = await seed(),
		w = worker(0)
	const before = await e.run("get", { id: existing.id })
	completion = "malformed-review"
	await w.tick()
	expect(requests).toHaveLength(2)
	expect(readConsolidation(e.root).pending[incoming.id].retryAt).toBe(60000)
	expect((await e.run("get", { id: existing.id })).hash).toBe(before.hash)
	expect(memoryText((await e.run("get", { id: incoming.id })).record)).toContain("still misses")
	completion = "normal"
	time = 59999
	await w.tick()
	expect(requests).toHaveLength(2)
	time++
	await w.tick()
	expect(requests).toHaveLength(3)
	expect(JSON.parse((requests[2].messages as { content: string }[])[1].content)).toHaveProperty("proposed")
	expect(readConsolidation(e.root).pending[incoming.id]).toBeUndefined()
	expect(memoryText((await e.run("get", { id: existing.id })).record)).toContain("around 2011")
	await w.tick()
	expect(requests).toHaveLength(3)
})
