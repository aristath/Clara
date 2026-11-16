import { afterEach, beforeEach, expect, it } from "vitest"
import { createServer, type Server } from "node:http"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { MemoryRecallPreview, SongyaRecord } from "../../../../apps/clara-ui/src/browser/index.js"
import { startTestGoHost } from "../../../server/test-go-host"
import { startSongyaWeb } from "../../../server/test-songya"
import { testTokenCount } from "../../../server/test-tokenizer"

let root: string,
	store: string,
	cookie: string,
	base: string,
	server: Server,
	front: Awaited<ReturnType<typeof startTestGoHost>>,
	songya: Awaited<ReturnType<typeof startSongyaWeb>>
let inputs: { input: string; model: string }[], embeddingsUnavailable: boolean, completions: number

async function request(path: string, method = "GET", body?: unknown, key?: string) {
	return fetch(front.url + path, {
		method,
		headers: { cookie, connection: "close", ...(key ? { "Idempotency-Key": key } : {}) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
}
async function json<T>(path: string, method = "GET", body?: unknown, key?: string): Promise<T> {
	const response = await request(path, method, body, key)
	const value: unknown = await response.json()
	expect(response.ok, JSON.stringify(value)).toBe(true)
	return value as T
}
async function save(text: string, user?: string, key = text) {
	const { data } = await json<{ data: { id: string } }>(
		"/api/memory/memories",
		"POST",
		{
			text,
			...(user ? { user } : {}),
			relations: [
				{ type: "related_to", target: { kind: "entities", name: "Alex", description: "A cello player" } },
			],
		},
		key,
	)
	expect(data.id).toMatch(/^m_/)
	return data.id
}
const read = (id: string) => json<SongyaRecord>(`/api/memory/memories/${id}`)
const listing = (query = "") => json<{ items: SongyaRecord[] }>("/api/memory/memories" + query)
const recall = (text = "orchestra") => json<MemoryRecallPreview>("/api/memory/recall-preview", "POST", { text })
function configure(value: Record<string, unknown>) {
	const path = join(store, "config.json")
	writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...value }))
}
async function contextFixture() {
	const { id } = await json<{ id: string }>("/api/sessions", "POST", { name: "Songya integration" })
	for (const content of ["orchestra", "How did she feel?"])
		await json(`/api/sessions/${id}/messages`, "POST", { role: "user", content })
	const path = join(root, "users/user-1/chats", id + ".md")
	const transcript = readFileSync(path)
	return {
		async preview() {
			const value = await json(`/api/sessions/${id}/context?source=preview`)
			expect(readFileSync(path)).toEqual(transcript)
			expect(completions).toBe(0)
			return JSON.stringify(value)
		},
	}
}

beforeEach(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-active-songya-")), ".clara")
	store = join(root, "memory")
	mkdirSync(store, { recursive: true })
	inputs = []
	embeddingsUnavailable = false
	completions = 0
	cookie = ""
	server = createServer((req, res) => {
		void (async () => {
			res.setHeader("content-type", "application/json")
			if (req.url?.includes("chat/completions")) {
				completions++
				res.writeHead(500).end()
				return
			}
			if (req.method === "GET") {
				res.end(
					JSON.stringify(
						req.url === "/v1/models"
							? { data: [{ id: "fixture", context_window: 262144 }] }
							: req.url === "/api/models"
								? [{ id: "fixture", context: 262144 }]
								: [],
					),
				)
				return
			}
			let raw = ""
			for await (const chunk of req) raw += String(chunk)
			if (req.url === "/api/token-count") {
				res.end(JSON.stringify(await testTokenCount(JSON.parse(raw), 262144)))
				return
			}
			const body = JSON.parse(raw) as { input: string; model: string }
			inputs.push(body)
			if (embeddingsUnavailable) {
				res.writeHead(503).end()
				return
			}
			const musical = /cello|orchestra/.test(body.input)
			res.end(
				JSON.stringify({
					data: [
						{
							embedding:
								body.model === "wide" ? (musical ? [1, 0, 0] : [0, 1, 0]) : musical ? [1, 0] : [0, 1],
						},
					],
				}),
			)
		})().catch((error: unknown) => res.destroy(error instanceof Error ? error : undefined))
	})
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
	base = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`
	writeFileSync(join(store, "config.json"), JSON.stringify({ embeddings: { model: "fixture", base_url: base } }))
	songya = await startSongyaWeb(store)
	front = await startTestGoHost(root)
	const login = await request("/api/auth/login", "POST", { userId: "user-1", pin: "0000" })
	expect(login.ok).toBe(true)
	cookie = login.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ")
	await json("/api/settings/device", "POST", {
		llmBaseUrl: base,
		llmApiKey: "fixture",
		defaultModel: "fixture",
		contextSize: 262144,
		mcpServers: [{ name: "songya", command: resolve(".bin/songya-mcp"), args: ["--store", "~/.clara/memory"] }],
		memoryContext: { enabled: true },
		songyaBaseUrl: songya.url,
	})
})
afterEach(async () => {
	await front?.close()
	await songya?.close()
	server?.closeAllConnections()
	if (server) await new Promise<void>((done) => server.close(() => done()))
	if (root) rmSync(join(root, ".."), { recursive: true, force: true })
})

it("shares shorthand paths across real MCP/query consumers and replays original write keys without duplication after Core loss", async () => {
	const id = await save("A cello rehearsal.")
	expect(await save("A cello rehearsal.")).toBe(id)
	const input = { append: "I felt joyful afterwards." }
	await json(`/api/memory/memories/${id}`, "PATCH", input, "original-run:original-call")
	await front.restart("SIGKILL")
	await json(`/api/memory/memories/${id}`, "PATCH", input, "original-run:original-call")
	expect((await read(id)).body.split("I felt joyful afterwards.")).toHaveLength(2)
	expect((await listing()).items.map((record) => record.id)).toEqual([id])
	expect((await json<{ engine: string }>("/api/memory/configuration")).engine).toBe("songya")
	expect(existsSync(resolve("~")), "Reconciliation started a second Songya store with an unexpanded path").toBe(false)
})

it("browses current-user plus Clara records and stats while retaining explicit all-user queries and native tools", async () => {
	const userOne = await save("Our cello rehearsal.")
	const clara = await save("Clara loved the cello performance.", "clara")
	const userTwo = await save("MARY_ONLY cello account.", "user-2")
	expect((await listing()).items.map((r) => r.id).sort()).toEqual([userOne, clara].sort())
	expect((await json<{ totalMemories: number }>("/api/memory/stats")).totalMemories).toBe(2)
	expect((await listing("?user=all")).items.map((r) => r.id)).toContain(userTwo)
	expect((await listing("?kind=entities&user=user-2")).items).toHaveLength(1)
	const { tools } = await json<{ tools: { name: string }[] }>("/api/tools")
	expect(tools.some((t) => t.name.startsWith("mcp__songya__"))).toBe(true)
	expect(
		tools.filter((t) => /^memory_(create|read|update|delete|list|search|graph|vocabulary)$/.test(t.name)),
	).toEqual([])
	const context = await contextFixture()
	const text = await context.preview()
	expect(text).toContain(userOne)
	expect(text).toContain(clara)
	expect(text).not.toContain("MARY_ONLY")
	expect(inputs.map((r) => r.input)).toContain("How did she feel?")
})

it("uses changed embedding models and vector dimensions without losing historical recall or repeating cached embeddings", async () => {
	const id = await save("A cello rehearsal.")
	expect((await recall()).candidates.some((r) => r.id === id)).toBe(true)
	configure({ embeddings: { model: "wide", base_url: base } })
	expect((await recall()).candidates.some((r) => r.id === id)).toBe(true)
	expect(inputs.filter((r) => r.model === "wide").map((r) => r.input)).toContain("orchestra")
	const count = inputs.filter((r) => r.model === "wide" && r.input === "orchestra").length
	await recall()
	expect(inputs.filter((r) => r.model === "wide" && r.input === "orchestra")).toHaveLength(count)
})

it("reports embedding outages honestly while durable writes and reads continue, then recovers", async () => {
	const id = await save("A cello rehearsal.")
	embeddingsUnavailable = true
	const failed = await recall("orchestra after an outage")
	expect(failed.status).toBe("unavailable")
	expect(failed.candidates).toEqual([])
	expect(failed.diagnostics?.length).toBeGreaterThan(0)
	expect((await read(id)).body).toContain("cello")
	await save("A memory saved while embedding service is offline.")
	embeddingsUnavailable = false
	expect((await recall("orchestra after an outage")).candidates.some((r) => r.id === id)).toBe(true)
})

it("preserves injected context through unavailable directories and recovers edits without changing the transcript", async () => {
	const id = await save("A cello rehearsal.")
	const context = await contextFixture()
	expect(await context.preview()).toContain(id)
	await json(`/api/memory/memories/${id}`, "PATCH", { append: "I felt joyful." }, "enrich")
	expect(await context.preview()).toContain("joyful")
	const path = join(store, "memories"),
		held = join(root, "held-memories")
	for (const blocked of [true, false]) {
		renameSync(path, held)
		if (blocked) writeFileSync(path, "temporarily blocked")
		try {
			if (blocked) expect((await request(`/api/memory/memories/${id}`)).status).toBe(503)
			expect((await listing("?kind=entities")).items).toHaveLength(1)
			const retained = await context.preview()
			expect(retained).toContain(id)
			expect(retained).toContain("joyful")
		} finally {
			rmSync(path, { recursive: true, force: true })
			renameSync(held, path)
		}
	}
	expect((await read(id)).body).toContain("joyful")
	expect((await recall()).status).toBe("ready")
})

it("accepts connected records without a score and follows changed Songya policy without local filtering", async () => {
	const id = await save("A quiet garden afternoon.")
	const policy = {
		direct_limit: 1,
		min_score: 0.9,
		search_kinds: ["entities"],
		return_kinds: ["memories"],
		connection_depth: 1,
		connected_limit: 3,
		relation_types: ["related_to"],
	}
	configure({ recall: policy })
	const result = await recall()
	expect(result.candidates).toHaveLength(1)
	expect(result.candidates[0]).toMatchObject({ id, score: null, reason: "connection", depth: 1 })
	expect(result.candidates[0].path?.[0].to).toBe(id)
	const context = await contextFixture()
	expect(await context.preview()).toContain(id)
	configure({ recall: { ...policy, connection_depth: 0 } })
	expect((await recall()).candidates).toEqual([])
	expect(await context.preview()).toContain(id)
})

it("shares durable folder attachments between real Songya HTTP/MCP and Clara query reads", async () => {
	const id = await save("John kept a written note.")
	const bytes = "Mary's original letter.\nNo generated summary."
	const response = await fetch(`${songya.url}/api/uploads/clara-file-receipt?scope=chat:user-1&filename=letter.txt`, {
		method: "PUT",
		headers: { "Content-Type": "application/octet-stream" },
		body: bytes,
	})
	expect(response.ok).toBe(true)
	const upload = (await response.json()) as { upload: string }
	const client = new Client({ name: "clara-file-fixture", version: "1" })
	try {
		await client.connect(
			new StdioClientTransport({ command: resolve(".bin/songya-mcp"), args: ["--store", store] }),
		)
		async function tool<T>(name: string, args: Record<string, unknown>, key: string): Promise<T> {
			const result = await client.callTool({ name, arguments: args, _meta: { "songya/request-key": key } })
			expect(result.isError, JSON.stringify(result)).not.toBe(true)
			return (result.structuredContent as { data: T }).data
		}
		const { revision } = await tool<{ revision: string }>("list_files", { id }, "clara-file-list")
		const args = { id, revision, upload: upload.upload }
		const attached = await tool("attach_file", args, "clara-file-attach")
		expect(attached).toMatchObject({ status: "committed", filename: "letter.txt" })
		expect(await tool("attach_file", args, "clara-file-attach")).toEqual(attached)
		expect(
			(await tool<{ text: string }>("read_file", { id, filename: "letter.txt" }, "clara-file-read")).text,
		).toBe(bytes)
	} finally {
		await client.close()
	}
	expect(await (await fetch(`${songya.url}/api/records/${id}/files/letter.txt`)).text()).toBe(bytes)
	expect(await read(id)).toMatchObject({ source: `memories/${id}/record.md`, body: "John kept a written note." })
	expect(readFileSync(join(store, "memories", id, "letter.txt"), "utf8")).toBe(bytes)
})
