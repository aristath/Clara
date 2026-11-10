import { testTokenCount } from "./test-tokenizer"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { startSongyaWeb } from "$lib/server/memory/songya-test-support"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"

async function json<T>(response: { json(): Promise<unknown> }): Promise<T> {
	return (await response.json()) as T
}
let songyaWeb: Awaited<ReturnType<typeof startSongyaWeb>>
let root: string, server: ServerType, embeddings: Server, browser: Browser, context: BrowserContext, id: string
let transcript: Buffer,
	legacy: Buffer,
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
			if (req.url === "/api/token-count") {
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify(testTokenCount(JSON.parse(raw), 262144)))
				return
			}
			const { input } = JSON.parse(raw) as { input: string }
			res.setHeader("content-type", "application/json")
			res.end(JSON.stringify({ data: [{ embedding: /cello|orchestra/i.test(input) ? [1, 0] : [0, 1] }] }))
		})
	})
	await new Promise<void>((r) => embeddings.listen(0, "127.0.0.1", r))
	const base = `http://127.0.0.1:${(embeddings.address() as { port: number }).port}/v1`
	writeFileSync(
		join(root, "memory", "config.json"),
		JSON.stringify({ embeddings: { model: "fixture", base_url: base } }),
	)
	songyaWeb = await startSongyaWeb(join(root, "memory"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/integrations/llm", async (original) => ({
		...(await original<typeof import("$lib/server/integrations/llm")>()),
		fetchModelContextWindow: () => Promise.resolve(262144),
	}))
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((r) => {
		server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) => r(info.port))
	})
	const { saveDeviceSettings } = await import("$lib/server/core/settings-test-support")
	// No engine selector: fresh startup defaults to Songya despite retained legacy settings.
	await saveDeviceSettings({
		llmBaseUrl: base,
		llmApiKey: "fixture",
		defaultModel: "fixture",
		contextSize: 262144,
		mcpServers: [{ name: "songya", command: resolve(".bin/songya-mcp"), args: ["--store", join(root, "memory")] }],
		memoryContext: { enabled: true },
		songyaBaseUrl: songyaWeb.url,
	})
	const persistedSettings = JSON.parse(readFileSync(join(root, "shared", "settings.json"), "utf8")) as {
		songyaBaseUrl?: string
	}
	expect(persistedSettings.songyaBaseUrl).toBe(songyaWeb.url)
	const { loadSettings } = await import("$lib/server/core/settings")
	expect((await loadSettings()).songyaBaseUrl).toBe(songyaWeb.url)
	const old = join(root, "users", "user-1", "memories", "retained")
	mkdirSync(old, { recursive: true })
	writeFileSync(join(old, ".consolidation.json"), '{"version":2,"pending":{"accepted":{"owner":"user-1","retryAt":0}}}')
	legacy = readFileSync(join(old, ".consolidation.json"))
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({
		baseURL: `http://127.0.0.1:${port}`,
		viewport: { width: 390, height: 844 },
		isMobile: true,
		hasTouch: true,
	})
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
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
	const { runWithUserContext } = await import("$lib/server/core/users"),
		{ chatStore } = await import("$lib/server/chat/file-store")
	runWithUserContext("user-1", () => {
		const files = chatStore()
		files.create({
			format: 2,
			id: "songya-context",
			name: "Songya context",
			name_source: "manual",
			created_at: 1,
			updated_at: 1,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
		files.appendMessage("songya-context", "user", "Tell me about Alex at the orchestra")
		transcript = readFileSync(files.path("songya-context"))
	})
}, 120000)
afterAll(async () => {
	await context?.close()
	await browser?.close()
	const { shutdownPool } = await import("$lib/server/integrations/mcp-pool")
	await shutdownPool()
	await new Promise<void>((r) => (server ? server.close(() => r()) : r()))
	await songyaWeb?.close()
	embeddings?.closeAllConnections()
	await new Promise<void>((r) => (embeddings ? embeddings.close(() => r()) : r()))
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/integrations/llm")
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

it("prepares actual injected context with Songya IDs, both agreed owners, no legacy tools, and no extra LLM call", async () => {
	const response = await context.request.get("/api/sessions/songya-context/context?source=preview")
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
	expect(readFileSync(join(root, "users", "user-1", "chats", "songya-context.md"))).toEqual(transcript)
	expect(readFileSync(join(root, "users", "user-1", "memories", "retained", ".consolidation.json"))).toEqual(legacy)
})
