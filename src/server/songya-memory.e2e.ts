import { testTokenCount } from "./test-tokenizer"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startSongyaWeb } from "./test-songya"
import { afterAll, beforeAll, expect, it } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { Server as ServerType } from "node:http"

async function json<T>(response: { json(): Promise<unknown> }): Promise<T> {
	return (await response.json()) as T
}
let songyaWeb: Awaited<ReturnType<typeof startSongyaWeb>>
let root: string,
	server: ServerType,
	embeddings: Server,
	browser: Browser,
	context: BrowserContext,
	id: string,
	sessionId: string
let transcript: Buffer,
	completions = 0
beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-songya-browser-")), ".clara")
	mkdirSync(root, { recursive: true })
	mkdirSync(join(root, "shared"), { recursive: true })
	mkdirSync(join(root, "memory"))
	embeddings = createServer((req, res) => {
		if (req.url?.includes("chat/completions")) {
			completions++
			res.writeHead(500)
			res.end()
			return
		}
		if (req.method === "GET") {
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify({ data: [{ id: "fixture", context_length: 262144 }] }))
			return
		}
		let raw = ""
		req.on("data", (b: Buffer) => (raw += b.toString()))
		req.on("end", () => {
			void (async () => {
				if (req.url === "/api/token-count") {
					res.setHeader("content-type", "application/json")
					res.end(JSON.stringify(await testTokenCount(JSON.parse(raw), 262144)))
					return
				}
				const { input } = JSON.parse(raw) as { input: string }
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ data: [{ embedding: /cello|orchestra/i.test(input) ? [1, 0] : [0, 1] }] }))
			})().catch((error: unknown) => res.destroy(error instanceof Error ? error : undefined))
		})
	})
	await new Promise<void>((r) => embeddings.listen(0, "127.0.0.1", r))
	const base = `http://127.0.0.1:${(embeddings.address() as { port: number }).port}/v1`
	writeFileSync(
		join(root, "memory", "config.json"),
		JSON.stringify({ embeddings: { model: "fixture", base_url: base } }),
	)
	songyaWeb = await startSongyaWeb(join(root, "memory"))
	const { serve } = await import("./test-server")

	const port = await new Promise<number>((r) => {
		server = serve(root, { hostname: "127.0.0.1", port: 0 }, (info) => r(info.port))
	})

	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({
		baseURL: `http://127.0.0.1:${port}`,
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	})
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	expect(
		(
			await context.request.post("/api/settings/device", {
				data: {
					llmBaseUrl: base,
					llmApiKey: "fixture",
					defaultModel: "fixture",
					contextSize: 262144,
					mcpServers: [
						{
							name: "songya",
							command: resolve(".bin/songya-mcp"),
							args: ["--store", join(root, "memory")],
						},
					],
					memoryContext: { enabled: true },
					songyaBaseUrl: songyaWeb.url,
				},
			})
		).ok(),
	).toBe(true)

	const save = async (text: string, user?: string) => {
		const response = await context.request.post("/api/memory/memories", {
			headers: { "Idempotency-Key": text },
			data: {
				text,
				time: { date: null, earliest: "2000-01-01", latest: "2004-12-31" },
				relations: [
					{
						type: "related_to",
						target: { kind: "entities", name: "Alex", type: "person", description: "A cello player" },
					},
				],
				...(user ? { user } : {}),
			},
		})
		expect(response.ok()).toBe(true)
		return (await json<{ data: { id: string } }>(response)).data.id
	}
	id = await save("Alex played cello. I remember our nervous rehearsal.")
	await save("I loved the cello performance.", "clara")
	await save("MARY_ONLY cello account.", "user-2")
	const session = await context.request.post("/api/sessions", { data: { name: "Songya context" } })
	expect(session.status()).toBe(201)
	sessionId = ((await session.json()) as { id: string }).id
	expect(
		(
			await context.request.post(`/api/sessions/${sessionId}/messages`, {
				data: { role: "user", content: "Tell me about Alex at the orchestra" },
			})
		).ok(),
	).toBe(true)
	transcript = readFileSync(join(root, "users", "user-1", "chats", sessionId + ".md"))
}, 120000)
afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
	await songyaWeb?.close()
	embeddings?.closeAllConnections()
	await new Promise<void>((r) => (embeddings ? embeddings.close(() => r()) : r()))
	if (root) rmSync(join(root, ".."), { recursive: true, force: true })
})

it("durably enriches through the Songya API and MCP", async () => {
	const response = await context.request.patch(`/api/memory/memories/${id}`, {
		data: { append: "I felt joyful afterwards." },
		headers: { "Idempotency-Key": "songya-enrichment" },
	})
	expect(response.ok()).toBe(true)
	expect((await json<{ body: string }>(await context.request.get(`/api/memory/memories/${id}`))).body).toContain(
		"joyful afterwards",
	)
	expect(readFileSync(join(root, "memory", "memories", `${id}/record.md`), "utf8")).toContain("joyful afterwards")
	expect((await json<{ engine: string }>(await context.request.get("/api/memory/configuration"))).engine).toBe(
		"songya",
	)
})

it("prepares actual injected context with Songya IDs, both agreed owners, current tools, and no extra LLM call", async () => {
	const response = await context.request.get(`/api/sessions/${sessionId}/context?source=preview`)
	expect(response.ok()).toBe(true)
	const { snapshot } = await json<{ snapshot: { request: { messages: unknown[] } } }>(response)
	const text = JSON.stringify(snapshot.request.messages)
	expect(text.includes(id), text).toBe(true)
	expect(text).toContain("I loved the cello performance")
	expect(text).not.toContain("MARY_ONLY")
	expect(text).toContain("joyful afterwards")
	expect(text).not.toContain("original_accounts")
	expect(text).toContain("Songya holds lasting memories across conversations")
	const tools = (await json<{ tools: { name: string }[] }>(await context.request.get("/api/tools"))).tools
	expect(tools.some((t) => t.name.startsWith("mcp__songya__"))).toBe(true)
	expect(tools.some((t) => /^memory_(create|read|update|delete|list|search|graph|vocabulary)$/.test(t.name))).toBe(
		false,
	)
	expect(completions).toBe(0)
	expect(readFileSync(join(root, "users", "user-1", "chats", sessionId + ".md"))).toEqual(transcript)
})
