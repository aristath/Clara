import { beginAgentWork } from "../core/agent-busy"
import { callBuiltinTool, getBuiltinToolCatalog } from "../tools/registry"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import { runWithUserContext } from "../core/users"
import * as users from "../core/users"
import * as settingsModule from "../core/settings"
import { markdownMemoryEngine } from "./markdown-config"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord, memoryText } from "./records"
import { readConsolidation } from "./consolidation-ledger"
import { MemoryConsolidator } from "./consolidation-service"
import type { Settings } from "@clara/shared"

let server: Server,
	settings: Settings,
	requests: Record<string, unknown>[],
	failEmbeddings = false,
	holdModel = false,
	holdEmbeddings = false
let entered: () => void = () => undefined
const workers: MemoryConsolidator[] = []
let releaseModel: () => void = () => undefined,
	releaseEmbeddings: () => void = () => undefined
beforeEach(async () => {
	requests = []
	failEmbeddings = false
	holdModel = false
	holdEmbeddings = false
	server = createServer((req, res) => {
		let text = ""
		req.on("data", (b: Buffer) => {
			text += b.toString()
		})
		req.on("end", () => {
			const body = JSON.parse(text) as Record<string, unknown>
			if (req.url?.endsWith("/embeddings")) {
				const reply = () => {
					res.setHeader("content-type", "application/json")
					if (failEmbeddings) {
						res.statusCode = 503
						res.end("{}")
						return
					}
					const inputs = Array.isArray(body.input) ? body.input : [body.input]
					res.end(
						JSON.stringify({
							data: inputs.map((input, index) => ({
								index,
								embedding: String(input).includes("dog") ? [1, 0] : [0, 1],
							})),
						}),
					)
				}
				if (holdEmbeddings) {
					releaseEmbeddings = reply
					entered()
				} else reply()
				return
			}
			requests.push(body)
			entered()
			const reply = () => {
				const messages = body.messages as { content: string }[]
				const splitting = !messages[1].content.startsWith("{")
				const pair = splitting
					? undefined
					: (JSON.parse(messages[1].content) as { existing: string; new: string })
				const action = pair?.existing.includes("dog") && pair?.new.includes("dog") ? "KEEP_NEW" : "KEEP_BOTH"
				const result = splitting
					? [{ text: messages[1].content, taxonomies: {} }]
					: { action, reason: "Synthetic comparison" }
				res.writeHead(200, { "content-type": "text/event-stream" })
				res.end(
					"data: " +
						JSON.stringify({
							id: "comparison",
							object: "chat.completion.chunk",
							choices: [
								{
									index: 0,
									delta: { content: JSON.stringify(result) },
									finish_reason: "stop",
								},
							],
						}) +
						"\n\ndata: [DONE]\n\n",
				)
			}
			if (holdModel) releaseModel = reply
			else reply()
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("No test port")
	const url = `http://127.0.0.1:${address.port}/v1`
	settings = {
		llmBaseUrl: url,
		llmApiKey: "test",
		defaultModel: "main-model",
		workspace: "/tmp",
		mcpServers: [],
		memoryStore: {
			backend: "markdown",
			consolidationPrompt: "Use the four agreed actions. Return JSON.",
			splittingPrompt: "Split into standalone memories with metadata.",
			mem0: {
				userId: "consolidation-worker",
				collectionName: crypto.randomUUID(),
				embeddingBaseUrl: url,
				embeddingModel: "test",
				embeddingDims: 2,
			},
		},
	}
	vi.spyOn(users, "loadProfiles").mockResolvedValue([{ id: "consolidation-worker", label: "Synthetic" }])
	vi.spyOn(settingsModule, "loadSettings").mockImplementation(() => Promise.resolve(settings))
})
afterEach(async () => {
	await Promise.all(workers.splice(0).map((w) => w.stop()))
	vi.restoreAllMocks()
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
})
function worker(busy?: () => boolean) {
	const w = new MemoryConsolidator(busy, Date.now, 0)
	workers.push(w)
	return w
}
async function seed() {
	return runWithUserContext("consolidation-worker", async () => {
		const e = markdownMemoryEngine(settings),
			old = new MarkdownMemoryEngine(e.root)
		const historical = await createMemoryRecord(old, { body: "An unrelated historical memory about apples." })
		const a = await createMemoryRecord(old, { body: "Rowan's dog died." }, { original_account: "My dog died." })
		const b = await createMemoryRecord(
			e,
			{ body: "Rowan's dog died around 2011; he is unsure and still misses him." },
			{ original_account: "Around 2011. I still miss him." },
		)
		return { e, a, b, historical }
	})
}
it("runs new captures through embedding candidates and the main model without Clara's context or tools", async () => {
	const { e, a, b, historical } = await seed()
	const active = worker()
	await active.tick()
	expect(readConsolidation(e.root).pending[b.id].stage).toBe("unconsolidated")
	await active.tick()
	expect((await e.run("stats", undefined)).records).toBe(2)
	expect(memoryText((await e.run("get", { id: a.id })).record)).toContain("still misses")
	expect((await e.run("get", { id: historical.id })).record.id).toBe(historical.id)
	expect(readConsolidation(e.root).pending[b.id]).toBeUndefined()
	const readBack = await callBuiltinTool("memory_read", { id: a.id })
	expect(JSON.stringify(readBack)).toContain("still misses")
	expect(JSON.stringify(readBack)).not.toContain("consolidation")
	const advanced = await callBuiltinTool("memory_record", { action: "read", ids: [a.id] })
	expect(JSON.stringify(advanced)).not.toContain("requested_id")
	expect(JSON.stringify(advanced)).not.toContain("consolidation")
	expect(getBuiltinToolCatalog().some((t) => t.name.includes("consolidat"))).toBe(false)
	expect(requests.length).toBeGreaterThan(0)
	for (const [index, request] of requests.entries()) {
		expect(request.model).toBe("main-model")
		expect(request.tools).toBeUndefined()
		expect(request.reasoning_effort).toBe("xhigh")
		expect(request.chat_template_kwargs).toBeUndefined()
		expect(request.messages).toHaveLength(2)
		expect((request.messages as { content: string }[])[0].content).toBe(
			index === 0 ? settings.memoryStore!.splittingPrompt : settings.memoryStore!.consolidationPrompt,
		)
	}
	settings = {
		...settings,
		memoryStore: { ...settings.memoryStore, consolidationPrompt: "An edited comparison prompt." },
	}
	await runWithUserContext("consolidation-worker", () =>
		createMemoryRecord(e, { body: "A new memory about another subject." }),
	)
	await worker().tick()
	await worker().tick()
	expect((requests.at(-1)!.messages as { content: string }[])[0].content).toBe("An edited comparison prompt.")
})
it("defers failed retrieval durably and resumes consolidation without splitting again", async () => {
	const { e, a, b } = await seed()
	await worker().tick()
	failEmbeddings = true
	await worker().tick()
	expect(requests).toHaveLength(1)
	expect((await e.run("stats", undefined)).records).toBe(3)
	const pending = readConsolidation(e.root).pending[b.id]
	expect(pending.stage).toBe("unconsolidated")
	expect(pending.retryAt).toBeGreaterThan(Date.now())
	failEmbeddings = false
	await worker().tick(pending.retryAt + 1)
	expect(readConsolidation(e.root).pending[b.id]).toBeUndefined()
	expect((await e.run("get", { id: a.id })).record.id).toBe(b.id)
	expect(requests).toHaveLength(2)
})
it("yields to foreground work and aborts active inference on shutdown without losing the capture", async () => {
	const { e, b } = await seed()
	await worker(() => true).tick()
	expect(requests).toHaveLength(0)
	holdModel = true
	const active = worker()
	const requested = new Promise<void>((resolve) => {
		entered = resolve
	})
	const running = active.tick()
	await requested
	await active.stop()
	await running
	expect(readConsolidation(e.root).pending[b.id]).toBeDefined()
	expect((await e.run("stats", undefined)).records).toBe(3)
	holdModel = false
	await worker().tick()
	await worker().tick()
	expect(readConsolidation(e.root).pending[b.id]).toBeUndefined()
})

it("lets an in-flight embedding request finish, then pauses before model inference", async () => {
	const { e, b } = await seed()
	const active = worker()
	await active.tick()
	holdEmbeddings = true
	const requested = new Promise<void>((resolve) => {
		entered = resolve
	})
	const running = active.tick()
	await requested
	const finish = beginAgentWork("chat", "foreground-priority-test")
	try {
		holdEmbeddings = false
		releaseEmbeddings()
		await running
		expect(requests).toHaveLength(1) // Only the prior splitting request.
		expect(readConsolidation(e.root).pending[b.id].stage).toBe("unconsolidated")
		expect((await createMemoryRecord(e, { body: "A foreground capture remains usable." })).id).toBeDefined()
	} finally {
		finish()
	}
})

it("finishes a running split after foreground activity, without queuing consolidation", async () => {
	const { e, b } = await seed()
	const active = worker()
	holdModel = true
	const requested = new Promise<void>((resolve) => {
		entered = resolve
	})
	const running = active.tick()
	await requested
	const finish = beginAgentWork("chat", "split-in-flight")
	try {
		releaseModel()
		await running
		expect(readConsolidation(e.root).pending[b.id].stage).toBe("unconsolidated")
		await active.tick()
		expect(requests).toHaveLength(1)
	} finally {
		finish()
	}
})

it("waits five idle minutes, resetting the interval after foreground work ends", async () => {
	await seed()
	let now = 0
	const active = new MemoryConsolidator(undefined, () => now)
	workers.push(active)
	now = 299999
	await active.tick()
	expect(requests).toHaveLength(0)
	const finish = beginAgentWork("chat", "idle-reset")
	now = 400000
	finish()
	now = 699999
	await active.tick()
	expect(requests).toHaveLength(0)
	now = 700000
	await active.tick()
	expect(requests).toHaveLength(1)
})

it("finishes after the closest other memory returns KEEP_BOTH without trying a fallback", async () => {
	const { e, incoming } = await runWithUserContext("consolidation-worker", async () => {
		const e = markdownMemoryEngine(settings),
			raw = new MarkdownMemoryEngine(e.root)
		await createMemoryRecord(raw, { body: "A historical memory about apples." })
		await createMemoryRecord(raw, { body: "Rowan's dog died." })
		await createMemoryRecord(raw, { body: "Another memory about a dog." })
		const incoming = await createMemoryRecord(e, { body: "Another distinct memory about apples." })
		return { e, incoming }
	})
	await worker().tick()
	await worker().tick()
	expect(requests).toHaveLength(2)
	const pair = JSON.parse((requests[1].messages as { content: string }[])[1].content) as {
		existing: string
		new: string
	}
	expect(pair.existing).toBe("A historical memory about apples.")
	expect(pair.new).toBe("Another distinct memory about apples.")
	expect(readConsolidation(e.root).pending[incoming.id]).toBeUndefined()
	expect((await e.run("stats", undefined)).records).toBe(4)
})

it("bounds a stalled model request at ten minutes and retains its provisional capture for retry", async () => {
	const { e, b } = await seed()
	const deadline = new AbortController()
	const timeout = AbortSignal.timeout.bind(AbortSignal)
	const durations: number[] = []
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		durations.push(ms)
		return ms === 600000 ? deadline.signal : timeout(ms)
	})
	holdModel = true
	const active = worker()
	const requested = new Promise<void>((resolve) => {
		entered = resolve
	})
	const running = active.tick()
	await requested
	deadline.abort(new DOMException("Memory request timed out", "TimeoutError"))
	await running
	expect(durations).toContain(600000)
	expect(readConsolidation(e.root).pending[b.id]).toMatchObject({ stage: "provisional" })
	expect((await e.run("stats", undefined)).records).toBe(3)
	expect(readConsolidation(e.root).transaction).toBeUndefined()
})
