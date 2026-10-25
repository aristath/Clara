import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Settings } from "@clara/shared"
import { FileChatStore } from "../chat/file-store"
import { embeddingsPath } from "../chat/message-embeddings"
import { loadRecollections } from "./context"
import { MarkdownMemoryEngine } from "./markdown-engine"
import * as config from "./markdown-config"
import { createMemoryRecord } from "./records"
import { splitMemoryCapture } from "./splitting-capture"

let root: string, server: Server, settings: Settings, files: FileChatStore, engine: MarkdownMemoryEngine
type EmbeddingCache = Record<string, [string, string, string[]]>
let inputs: string[]
beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-current-recall-"))
	inputs = []
	server = createServer((req, res) => {
		let body = ""
		req.on("data", (b: Buffer) => {
			body += b.toString()
		})
		req.on("end", () => {
			const { input } = JSON.parse(body) as { input: string[] }
			inputs.push(...input)
			res.setHeader("Content-Type", "application/json")
			res.end(
				JSON.stringify({
					data: input.map((text, index) => ({ index, embedding: text.includes("Myra") ? [1, 0] : [0, 1] })),
				}),
			)
		})
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	settings = {
		llmBaseUrl: "http://unused",
		llmApiKey: "test",
		defaultModel: "unused",
		contextSize: 10000,
		workspace: "/tmp",
		mcpServers: [],
		memoryStore: {
			backend: "markdown",
			mem0: {
				userId: "test",
				collectionName: "ordinary",
				embeddingBaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
				embeddingModel: "embedding-test",
				embeddingDims: 2,
			},
		},
		memoryContext: {
			enabled: true,
			user: { limit: 3, minScore: 0.8 },
			assistant: { limit: 1, minScore: 0.8 },
			timeoutMs: 10000,
		},
	}
	engine = new MarkdownMemoryEngine(join(root, "memories"), {
		baseUrl: settings.memoryStore!.mem0!.embeddingBaseUrl!,
		model: "embedding-test",
		dimensions: 2,
	})
	vi.spyOn(config, "markdownMemoryEngine").mockReturnValue(engine)
	files = new FileChatStore(join(root, "chats"), "test")
	files.create({
		format: 1,
		id: "chat",
		name: "History",
		name_source: "manual",
		created_at: 1,
		updated_at: 1,
		agent_id: null,
		archived_at: null,
		meta: {},
	})
})
afterEach(async () => {
	server.closeAllConnections()
	await new Promise<void>((r) => server.close(() => r()))
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})
it("reopens an old conversation with today's Myra memories and reuses its message embeddings", async () => {
	const memory = await createMemoryRecord(engine, { body: "Myra teaches piano." })
	const earlier = files.appendMessage("chat", "user", "Tell me about Myra.")!
	const reply = files.appendMessage("chat", "assistant", "How was she?")!
	const latest = files.appendMessage("chat", "user", "She was OK.")!
	const transcript = readFileSync(files.path("chat"), "utf8")
	let recalled = await loadRecollections("chat", settings, files)
	expect(recalled.get(earlier.id)?.map((m) => m.id)).toContain(memory.id)
	const cache = JSON.parse(readFileSync(embeddingsPath(files.directory, "chat"), "utf8")) as EmbeddingCache
	expect(Object.keys(cache)).toHaveLength(3)
	expect(JSON.stringify(cache)).not.toContain(memory.id)
	expect(readFileSync(files.path("chat"), "utf8")).toBe(transcript)
	expect(files.read("chat")!.metadata.meta).not.toHaveProperty("related_memories")
	const queryCalls = inputs.filter((text) =>
		["Tell me about Myra.", "How was she?", "She was OK."].includes(text),
	).length
	expect(queryCalls).toBe(3)
	const doc = await engine.run("get", { id: memory.id })
	await engine.run("patch", { id: memory.id, expected_hash: doc.hash, changes: { body: "Myra now teaches violin." } })
	recalled = await loadRecollections("chat", settings, new FileChatStore(files.directory, "test"))
	expect(recalled.get(earlier.id)?.[0].content).toBe("Myra now teaches violin.")
	expect(inputs.filter((text) => ["Tell me about Myra.", "How was she?", "She was OK."].includes(text))).toHaveLength(
		queryCalls,
	)
	const changed = await engine.run("get", { id: memory.id })
	await engine.run("delete", { id: memory.id, expected_hash: changed.hash })
	recalled = await loadRecollections("chat", settings, files)
	expect([...recalled.values()].flat().some((m) => m.id === memory.id)).toBe(false)
	expect(recalled.has(latest.id)).toBe(true)
	expect(recalled.has(reply.id)).toBe(true)
})
it("finds a split child even when it no longer has the parent's ID", async () => {
	const captureEngine = new MarkdownMemoryEngine(
		engine.root,
		{ baseUrl: settings.memoryStore!.mem0!.embeddingBaseUrl!, model: "embedding-test", dimensions: 2 },
		"test",
	)
	vi.mocked(config.markdownMemoryEngine).mockReturnValue(captureEngine)
	const original = await createMemoryRecord(captureEngine, { body: "Myra teaches piano. The bike is blue." })
	const message = files.appendMessage("chat", "user", "Tell me about Myra.")!
	await loadRecollections("chat", settings, files)
	await splitMemoryCapture(settings, original.id, () =>
		Promise.resolve([
			{ text: "The bike is blue.", taxonomies: {} },
			{ text: "Myra teaches piano.", taxonomies: {} },
		]),
	)
	const recalled = (await loadRecollections("chat", settings, files)).get(message.id)!
	expect(recalled.some((m) => m.content === "Myra teaches piano." && m.id !== original.id)).toBe(true)
	expect(recalled.some((m) => m.id === original.id)).toBe(false)
})
it("embeds selected original messages only and prunes edited and deleted cache entries", async () => {
	await createMemoryRecord(engine, { body: "Myra teaches piano." })
	const old = files.appendMessage("chat", "user", "An excluded old topic.")!
	const current = files.appendMessage("chat", "user", "Myra's work")!
	await loadRecollections("chat", settings, files, new Set([current.id]))
	expect(inputs).not.toContain("An excluded old topic.")
	const cache = JSON.parse(readFileSync(embeddingsPath(files.directory, "chat"), "utf8")) as EmbeddingCache
	expect(Object.keys(cache)).toEqual([String(current.id)])
	files.updateMessage("chat", current.id, (m) => {
		m.content = { version: 1, parts: [{ type: "text", text: "Myra's new work" }] }
	})
	expect(existsSync(embeddingsPath(files.directory, "chat"))).toBe(false)
	await loadRecollections("chat", settings, files, new Set([current.id]))
	expect(inputs).toContain("Myra's new work")
	files.deleteMessage("chat", current.id)
	expect(existsSync(embeddingsPath(files.directory, "chat"))).toBe(false)
	expect(files.messages("chat").map((m) => m.id)).toEqual([old.id])
})
it("rebuilds corrupt vectors and invalidates cache when the model changes", async () => {
	await createMemoryRecord(engine, { body: "Myra teaches piano." })
	const m = files.appendMessage("chat", "user", "Myra's music")!
	await loadRecollections("chat", settings, files)
	const path = embeddingsPath(files.directory, "chat"),
		cache = JSON.parse(readFileSync(path, "utf8")) as EmbeddingCache
	cache[m.id][2] = ["broken"]
	writeFileSync(path, JSON.stringify(cache))
	await loadRecollections("chat", settings, files)
	settings.memoryStore!.mem0!.embeddingModel = "replacement-model"
	await loadRecollections("chat", settings, files)
	expect(inputs.filter((t) => t === "Myra's music")).toHaveLength(3)
	files.delete("chat")
	expect(existsSync(path)).toBe(false)
})
it("excludes evidence text from memory embeddings", async () => {
	const saved = await createMemoryRecord(
		engine,
		{ body: "The bicycle is blue." },
		{ original_account: "Myra teaches piano. This is a separate fact." },
	)
	files.appendMessage("chat", "user", "Myra's work")
	const result = await loadRecollections("chat", settings, files)
	expect([...result.values()].flat().some((m) => m.id === saved.id)).toBe(false)
	expect(inputs.some((t) => t.includes("This is a separate fact"))).toBe(false)
})
it("chunks long messages, suppresses repeated matches, and propagates embedding failures for retry", async () => {
	const saved = await createMemoryRecord(engine, { body: "Myra teaches piano." })
	const message = files.appendMessage(
		"chat",
		"user",
		"A bicycle description. ".repeat(160) + "\n\nMyra teaches piano.",
	)!
	let result = await loadRecollections("chat", settings, files)
	expect(result.get(message.id)?.map((m) => m.id)).toContain(saved.id)
	const cache = JSON.parse(readFileSync(embeddingsPath(files.directory, "chat"), "utf8")) as EmbeddingCache
	expect(cache[message.id][2].length).toBeGreaterThan(1)
	files.appendMessage("chat", "user", "New uncached message")
	await expect(
		loadRecollections("chat", settings, files, undefined, {
			embedder: () => Promise.reject(new Error("Embedding unavailable")),
		}),
	).rejects.toThrow("Embedding unavailable")
	result = await loadRecollections("chat", settings, files)
	expect([...result.values()].flat().filter((m) => m.id === saved.id)).toHaveLength(1)
})

it("rebuilds 600 message recalls in one catalogue operation and reuses all embeddings", async () => {
	await createMemoryRecord(engine, { body: "Myra teaches piano." })
	files.update("chat", (chat) => {
		chat.messages = Array.from({ length: 600 }, (_, i) => ({
			id: i + 100,
			session_id: "chat",
			role: i % 2 === 0 ? "user" : "assistant",
			content: { version: 1, parts: [{ type: "text", text: `Myra discussion ${i}` }] },
			created_at: i + 1,
			state: "final",
			kind: "raw",
			finalized_at: i + 1,
		}))
	})
	const embedder = vi.fn((texts: string[]) => Promise.resolve(texts.map(() => [1, 0])))
	const raw = vi.spyOn(engine, "raw")
	let recalled = await loadRecollections("chat", settings, files, undefined, { embedder })
	expect(recalled.size).toBe(600)
	expect([...recalled.values()].flat()).toHaveLength(1)
	expect(embedder).toHaveBeenCalledTimes(600)
	recalled = await loadRecollections("chat", settings, files, undefined, { embedder })
	expect(recalled.size).toBe(600)
	expect(embedder).toHaveBeenCalledTimes(600)
	expect(raw.mock.calls.filter(([command]) => command === "search-many")).toHaveLength(2)
	expect(raw.mock.calls.filter(([command]) => command === "search")).toHaveLength(0)
})

it("does not publish an embedding for a message edited while embedding was in flight", async () => {
	await createMemoryRecord(engine, { body: "Myra teaches piano." })
	const m = files.appendMessage("chat", "user", "Myra before an edit")!
	let release!: (v: number[][]) => void
	const embedder = vi.fn(
		() =>
			new Promise<number[][]>((resolve) => {
				release = resolve
			}),
	)
	const run = loadRecollections("chat", settings, files, undefined, { embedder })
	await vi.waitFor(() => expect(embedder).toHaveBeenCalled())
	files.updateMessage("chat", m.id, (message) => {
		message.content = { version: 1, parts: [{ type: "text", text: "An unrelated updated topic" }] }
	})
	release([[1, 0]])
	expect((await run).has(m.id)).toBe(false)
	const cache = JSON.parse(readFileSync(embeddingsPath(files.directory, "chat"), "utf8")) as EmbeddingCache
	expect(cache[m.id]).toBeUndefined()
})
