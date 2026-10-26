import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server } from "node:http"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { isRuntimeObservation, type ChatContextSnapshot } from "@clara/shared"
import type OpenAI from "openai"

let root: string, server: ServerType, embeddings: Server, browser: Browser, context: BrowserContext, page: Page
const requests: OpenAI.Chat.ChatCompletionCreateParams[] = []
let strictTemplate = false
let roleRejections = 0
const embeddingInputs: string[] = []
const records = new Map<string, string>()
beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-contextual-memory-"))
	mkdirSync(join(root, "tasks"), { recursive: true })
	embeddings = createServer((req, res) => {
		let body = ""
		req.on("data", (part: Buffer) => {
			body += part.toString()
		})
		req.on("end", () => {
			const { input } = JSON.parse(body) as { input: string[] }
			embeddingInputs.push(...input)
			res.setHeader("Content-Type", "application/json")
			res.end(
				JSON.stringify({
					data: input.map((text, index) => ({
						index,
						embedding: text.toLowerCase().includes("garlic")
							? [0, 1, 0]
							: text.toLowerCase().includes("basil")
								? [0, 0, 1]
								: [1, 0, 0],
					})),
				}),
			)
		})
	})
	await new Promise<void>((resolve) => embeddings.listen(0, "127.0.0.1", resolve))
	const address = embeddings.address() as { port: number }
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
		createLLMClient: () => ({
			chat: {
				completions: {
					create: (params: OpenAI.Chat.ChatCompletionCreateParams) => {
						if (strictTemplate && params.messages.some((m, i) => m.role === "system" && i !== 0)) {
							roleRejections++
							throw new Error("400 System message must be at the beginning.")
						}
						requests.push(JSON.parse(JSON.stringify(params)) as OpenAI.Chat.ChatCompletionCreateParams)
						const latest = params.messages
							.filter((m) => m.role === "user" && !isRuntimeObservation(m))
							.at(-1)
						const latestText =
							typeof latest?.content === "string" ? latest.content : JSON.stringify(latest?.content)
						const continuation = latestText?.includes("continuation-test")
						const hasNote = params.messages.some(
							(m) => m.role === "tool" && m.tool_call_id === "recall-note",
						)
						const answer =
							continuation && hasNote
								? "Continuation finished."
								: latestText?.includes("garlic")
									? "Garlic answer."
									: "Basil is lovely."
						return Promise.resolve(
							params.stream
								? {
										async *[Symbol.asyncIterator]() {
											await Promise.resolve()
											yield {
												choices: [
													{
														index: 0,
														delta: {
															content: answer,
															...(continuation && !hasNote
																? {
																		tool_calls: [
																			{
																				index: 0,
																				id: "recall-note",
																				type: "function",
																				function: {
																					name: "conversation_memory_write",
																					arguments: JSON.stringify({
																						content: "Temporary note",
																					}),
																				},
																			},
																		],
																	}
																: {}),
														},
														finish_reason: null,
													},
												],
											}
											yield { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
										},
									}
								: { choices: [{ message: { content: "Food discussion" } }] },
						)
					},
				},
			},
		}),
	}))
	const { saveDeviceSettings, saveUserPreferences } = await import("$lib/server/core/settings")
	const { runWithUserContext } = await import("$lib/server/core/users")
	saveDeviceSettings({
		contextSize: 262144,
		defaultModel: "recall-test",
		llmBaseUrl: "http://127.0.0.1:1/v1",
		llmApiKey: "local",
		mcpServers: [],
		memoryStore: {
			backend: "markdown",
			mem0: {
				userId: "user-1",
				collectionName: "test",
				embeddingBaseUrl: `http://127.0.0.1:${address.port}/v1`,
				embeddingModel: "fixture",
				embeddingDims: 3,
			},
		},
	})
	await runWithUserContext("user-1", () => saveUserPreferences({ workspace: root }))
	const { loadSettings } = await import("$lib/server/core/settings")
	const { markdownMemoryEngine } = await import("$lib/server/memory/markdown-config")
	const engine = markdownMemoryEngine(await runWithUserContext("user-1", () => loadSettings()))
	for (const word of ["pasta", "basil", "garlic"]) {
		const record = await engine.run("create", {
			title: `${word} recollection`,
			body: `Saved ${word} memory, distinct from the spoken message.`,
		})
		records.set(word, record.id)
	}
	const { startMemoryRecall } = await import("$lib/server/memory/context")
	startMemoryRecall()
	const { createApp } = await import("./app"),
		{ serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL: `http://127.0.0.1:${port}`, viewport: { width: 1360, height: 900 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
})
afterAll(async () => {
	await (await import("$lib/server/memory/context")).stopMemoryRecall()
	;(await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await new Promise<void>((resolve) => (embeddings ? embeddings.close(() => resolve()) : resolve()))
	await (await import("$lib/server/integrations/mcp-pool")).__resetPoolForTests()
	if (root) rmSync(root, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/integrations/llm")
})

it("recalls pasta, Clara's basil association and garlic in place, preserving clean chat text and exact inspected requests", async () => {
	const session = (await (await context.request.post("/api/sessions", { data: { name: "Food" } })).json()) as {
		id: string
	}
	await page.goto("/app/chat")
	await page.evaluate((id) => localStorage.setItem("clara.activeSessionId", id), session.id)
	await page.reload()
	async function send(text: string, answer: string) {
		await page.getByLabel("Message", { exact: true }).fill(text)
		await page.getByRole("button", { name: "Send", exact: true }).click()
		await expect
			.poll(() => page.locator(".chat-message.assistant").allTextContents())
			.toContainEqual(expect.stringContaining(answer))
		await expect
			.poll(async () => {
				const { hasRunningChatRun } = await import("$lib/server/chat/run-state")
				return hasRunningChatRun(session.id) ? 1 : 0
			})
			.toBe(0)
	}
	await send("pasta", "Basil is lovely.")
	const first = (await (await context.request.get(`/api/sessions/${session.id}/context`)).json()) as {
		snapshot: ChatContextSnapshot
	}
	const firstMessages = first.snapshot.request.messages as { role: string; name?: string; content: string }[]
	const pastaAt = firstMessages.findIndex((m) => m.role === "user" && m.content.includes("pasta"))
	expect(pastaAt).toBeGreaterThan(0)
	expect(firstMessages[pastaAt].content).toBe("pasta")
	expect(firstMessages[pastaAt + 1]).toMatchObject({ role: "system", name: "recalled_memory" })
	expect(firstMessages[pastaAt + 1].content).toContain("<clara_recollection>")
	expect(firstMessages[pastaAt + 1].content).toContain(records.get("pasta"))
	expect(firstMessages[0].content).not.toContain("Saved pasta memory")
	await send("garlic", "Garlic answer.")
	const second = (await (await context.request.get(`/api/sessions/${session.id}/context`)).json()) as {
		snapshot: ChatContextSnapshot
	}
	const exact = requests.findLast((r) => r.stream && JSON.stringify(r.messages).includes("Saved garlic memory"))
	expect(second.snapshot.request).toEqual(exact)
	const wire = second.snapshot.request.messages as { role: string; name?: string; content: string }[]
	expect(wire.filter((m) => m.role === "system" && m.name === "recalled_memory")).toHaveLength(3)
	for (const word of ["pasta", "basil", "garlic"]) {
		const block = wire.find((m) => m.content?.includes(`"memory_id":"${records.get(word)!}"`))
		expect(block).toMatchObject({ role: "system", name: "recalled_memory" })
		expect(block?.content).toContain("<clara_recollection>")
	}
	expect(wire.filter((m) => m.role === "system" && !isRuntimeObservation(m))).toHaveLength(1)
	const { chatStore } = await import("$lib/server/chat/file-store")
	const files = chatStore("user-1"),
		chat = files.read(session.id)!
	expect(chat.metadata.meta).not.toHaveProperty("related_memories")
	for (const message of chat.messages) expect(JSON.stringify(message.content)).not.toContain("Saved ")
	const file = readFileSync(files.path(session.id), "utf8")
	expect(file).not.toContain('"related_memories"')
	expect(file).not.toContain("Saved pasta memory")
	// Final-message warming is asynchronous; preview may supply its first vector.
	const finalAnswerWasEmbedded = embeddingInputs.includes("Garlic answer.")
	const before = embeddingInputs.length
	await context.request.get(`/api/sessions/${session.id}/context?source=preview`)
	expect(embeddingInputs.slice(before)).toEqual(finalAnswerWasEmbedded ? [] : ["Garlic answer."])
	await page.getByRole("button", { name: "Inspect Clara’s context" }).click()
	await expect
		.poll(() => page.locator(".context-inspector-text").allTextContents())
		.toContainEqual(expect.stringContaining("Saved pasta memory"))
	await page.keyboard.press("Escape")
	expect(await page.locator(".chat-message").allTextContents()).not.toContainEqual(
		expect.stringContaining("Saved pasta memory"),
	)
})

it("makes Clara's finalized recollection available during a tool continuation without starting an extra turn", async () => {
	const session = (await (
		await context.request.post("/api/sessions", { data: { name: "Continuation" } })
	).json()) as { id: string }
	await page.goto("/app/chat")
	await page.evaluate((id) => localStorage.setItem("clara.activeSessionId", id), session.id)
	await page.reload()
	await page.getByLabel("Message", { exact: true }).fill("continuation-test")
	await page.getByRole("button", { name: "Send", exact: true }).click()
	await expect
		.poll(() => page.locator(".chat-message.assistant").allTextContents(), { timeout: 15_000 })
		.toContainEqual(expect.stringContaining("Continuation finished."))
	const continuationRequests = requests.filter(
		(r) =>
			r.stream &&
			r.messages.some(
				(m) => m.role === "user" && typeof m.content === "string" && m.content.includes("continuation-test"),
			),
	)
	expect(continuationRequests).toHaveLength(2)
	const wire = continuationRequests[1].messages as {
		role: string
		name?: string
		content?: string
		tool_call_id?: string
	}[]
	const noteAt = wire.findIndex((m) => m.role === "tool" && m.tool_call_id === "recall-note")
	expect(noteAt).toBeGreaterThan(0)
	expect(wire[noteAt].content).not.toContain("<clara_recollection>")
	expect(wire[noteAt + 1]).toMatchObject({ role: "system", name: "recalled_memory" })
	expect(wire[noteAt + 1].content).toContain("<clara_recollection>")
	expect(wire[noteAt + 1].content).toContain(records.get("basil"))
	// The same wording occurs in two different chats; each has its own sidecar.
	expect(embeddingInputs.filter((text) => text === "Basil is lovely.")).toHaveLength(2)
})

it("recovers from a strict template without moving memories or rewriting the chat", async () => {
	strictTemplate = true
	const rejectedBefore = roleRejections
	try {
		const session = (await (
			await context.request.post("/api/sessions", { data: { name: "Strict model" } })
		).json()) as { id: string }
		await context.request.post(`/api/sessions/${session.id}/messages`, {
			data: { role: "user", content: { version: 2, parts: [{ type: "text", text: "pasta" }] } },
		})
		const response = await context.request.post("/api/chat", { data: { sessionId: session.id, messages: [] } })
		expect(response.ok()).toBe(true)
		expect(await response.text()).not.toContain('"type":"error"')
		expect(roleRejections).toBeGreaterThan(rejectedBefore)
		const { snapshot } = (await (await context.request.get(`/api/sessions/${session.id}/context`)).json()) as {
			snapshot: ChatContextSnapshot
		}
		const wire = snapshot.request.messages as { role: string; name?: string; content: string }[]
		expect(wire[0].role).toBe("system")
		expect(wire.slice(1).every((m) => m.role !== "system")).toBe(true)
		const trigger = wire.findIndex((m) => m.role === "user" && m.content === "pasta")
		expect(wire[trigger + 1]).toMatchObject({ role: "user", name: "recalled_memory" })
		expect(wire[trigger + 1].content).toContain("not spoken by the user")
		const { chatStore } = await import("$lib/server/chat/file-store")
		const original = chatStore("user-1")
			.messages(session.id)
			.find((m) => m.role === "user")!
		expect(original.content.parts).toEqual([{ type: "text", text: "pasta" }])
	} finally {
		strictTemplate = false
	}
})

it("edits separate recall controls in Memory settings and preserves zero after saving and reopening", async () => {
	await page.goto("/app/settings")
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	expect(await page.getByLabel("Memories per user message", { exact: true }).inputValue()).toBe("3")
	expect(await page.getByLabel("Memories per Clara response", { exact: true }).inputValue()).toBe("1")
	await page.getByLabel("Memories per user message", { exact: true }).fill("0")
	await page.getByLabel("Clara response relevance threshold", { exact: true }).fill("0.9")
	const saved = page.waitForResponse(
		(r) => new URL(r.url()).pathname === "/api/settings/device" && r.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	expect(await (await context.request.get("/api/settings")).json()).toMatchObject({
		memoryContext: { user: { limit: 0, minScore: 0.5 }, assistant: { limit: 1, minScore: 0.9 } },
	})
	await page.reload()
	await page.getByRole("tab", { name: "Memory", exact: true }).click()
	expect(await page.getByLabel("Memories per user message", { exact: true }).inputValue()).toBe("0")
	expect(await page.getByLabel("Clara response relevance threshold", { exact: true }).inputValue()).toBe("0.9")
	expect(await page.getByText("Maximum context characters", { exact: true }).count()).toBe(0)
})
