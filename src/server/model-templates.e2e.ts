import { createServer, type Server } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"

let root: string,
	upstream: Server,
	server: ServerType,
	browser: Browser,
	context: BrowserContext,
	base: string,
	cookie: string
let rendered = ""
const requests: Record<string, unknown>[] = []
const original = "Original model template"
async function api(path: string, body?: object) {
	return fetch(base + path, {
		method: body ? "POST" : "GET",
		headers: { cookie, "content-type": "application/json" },
		...(body ? { body: JSON.stringify(body) } : {}),
	})
}
beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-model-template-e2e-")), ".clara")
	mkdirSync(root, { recursive: true })
	upstream = createServer((req, res) => {
		void (async () => {
			const chunks: Buffer[] = []
			for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
			const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : {}
			res.setHeader("content-type", "application/json")
			if (req.url === "/api/models")
				return res.end(
					JSON.stringify([
						{ id: "qwen-gpu", name: "Qwen GPU", weights_format: "safetensors", context: 262144 },
						{ id: "cpu", name: "CPU fallback", weights_format: "gguf" },
					]),
				)
			if (req.url === "/api/aliases") return res.end(JSON.stringify([{ alias: "default", target: "qwen-gpu" }]))
			if (req.url === "/v1/models")
				return res.end(JSON.stringify({ object: "list", data: [{ id: "default", object: "model" }] }))
			if (req.url === "/api/models/qwen-gpu/chat-template")
				return res.end(JSON.stringify({ template: original, supported: true }))
			if (req.url === "/tokenize") {
				if (body.chat_template === "broken") {
					res.statusCode = 400
					return res.end(JSON.stringify({ error: { message: "Invalid Jinja template" } }))
				}
				rendered = String(body.chat_template)
				return res.end(JSON.stringify({ tokens: [1, 2], count: 2 }))
			}
			if (req.url === "/detokenize") return res.end(JSON.stringify({ prompt: rendered }))
			if (req.url === "/v1/chat/completions") {
				requests.push(body)
				res.setHeader("content-type", "text/event-stream")
				return res.end(
					`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "A response." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
				)
			}
			res.statusCode = 404
			res.end("{}")
		})().catch((error: unknown) => {
			res.statusCode = 500
			res.end(JSON.stringify({ error: String(error) }))
		})
	})
	const port = await new Promise<number>((resolve) =>
		upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)),
	)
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
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const appPort = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	base = `http://127.0.0.1:${appPort}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL: base })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ")
	expect(
		(
			await api("/api/settings/device", {
				defaultModel: "default",
				llmBaseUrl: `http://127.0.0.1:${port}/v1`,
				llmApiKey: "local",
				mcpServers: [],
				autonomy: { generic: { enabled: false }, user: { enabled: false } },
				soulUpdate: { enabled: false },
				memoryContext: { enabled: false },
			})
		).ok,
	).toBe(true)
})
afterAll(async () => {
	;(await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	await (await import("$lib/server/tools/jobs/service")).stopToolJobs()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()))
	if (root) rmSync(join(root, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})
it("edits and previews a model copy, sends saved overrides, rejects invalid saves and restores the default", async () => {
	const page = await context.newPage()
	await page.goto("/app/settings")
	await page.getByRole("tab", { name: "Model templates", exact: true }).click()
	await page.getByRole("combobox", { name: "Template model", exact: true }).click()
	await page.getByRole("option", { name: "Qwen GPU", exact: true }).click()
	await page.getByRole("button", { name: "Copy model template", exact: true }).click()
	const editor = page.locator('.cm-content[aria-label="Model chat template"]')
	await editor.fill("custom {{ messages|length }}")
	await page.getByRole("checkbox", { name: "Use this template for this model" }).check()
	await page.getByRole("button", { name: "Validate and preview" }).click()
	await page.getByText("Valid template · 2 prompt tokens. No generation was run.", { exact: true }).waitFor()
	expect(await page.getByRole("textbox", { name: "Rendered model prompt", exact: true }).inputValue()).toBe(
		"custom {{ messages|length }}",
	)
	await page.getByRole("button", { name: "Save template", exact: true }).click()
	await page.getByText("Override saved. Applies on the next request.", { exact: true }).waitFor()
	expect(readFileSync(join(root, "model-templates/qwen-gpu.jinja"), "utf8")).toBe("custom {{ messages|length }}")
	const { id } = (await (await api("/api/sessions", { name: "Template test" })).json()) as { id: string }
	await (await api("/api/chat", { sessionId: id, messages: [{ role: "user", content: "Hello" }] })).text()
	expect(requests.at(-1)).toHaveProperty("chat_template_overrides", { "qwen-gpu": "custom {{ messages|length }}" })
	await editor.fill("broken")
	await page.getByRole("button", { name: "Save template", exact: true }).click()
	await page.getByText("Invalid Jinja template", { exact: true }).waitFor()
	expect(readFileSync(join(root, "model-templates/qwen-gpu.jinja"), "utf8")).toBe("custom {{ messages|length }}")
	await editor.fill("custom {{ messages|length }}")
	await page.getByRole("checkbox", { name: "Use this template for this model" }).uncheck()
	await page.getByRole("button", { name: "Save template", exact: true }).click()
	await page.getByText("Override disabled. The model's template will be used.", { exact: true }).waitFor()
	await (await api("/api/chat", { sessionId: id, messages: [{ role: "user", content: "Again" }] })).text()
	expect(requests.at(-1)).not.toHaveProperty("chat_template_overrides")
	await page.close()
})
