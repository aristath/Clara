import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { resolveChatCompaction, type ChatContextSnapshot } from "@clara/shared"
import type OpenAI from "openai"

let root: string, server: ServerType, browser: Browser, context: BrowserContext, page: Page
const requests: unknown[] = []
beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-context-inspector-"))
	mkdirSync(join(root, "tasks"), { recursive: true })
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
	vi.doMock("$lib/server/memory/context", () => ({
		prepareChatRecall: () => Promise.resolve(),
		loadRecollections: () => Promise.resolve(new Map()),
	}))
	vi.doMock("$lib/server/memory/vocabulary-context", () => ({
		memoryVocabularyContext: () => Promise.resolve("Inspector vocabulary"),
	}))
	vi.doMock("$lib/server/integrations/llm", async (importOriginal) => ({
		...(await importOriginal<typeof import("$lib/server/integrations/llm")>()),
		fetchModelContextWindow: () => Promise.resolve(262144),
		createLLMClient: () => ({
			chat: {
				completions: {
					create: (params: OpenAI.Chat.ChatCompletionCreateParams) => {
						requests.push(JSON.parse(JSON.stringify(params)))
						return Promise.resolve(
							params.stream
								? {
										async *[Symbol.asyncIterator]() {
											await Promise.resolve()
											const loopTest = params.messages.some(
												(m) => m.role === "user" && m.content === "Clean retry browser fixture",
											)
											if (loopTest) {
												const attempts = requests.filter((r) =>
													(r as OpenAI.Chat.ChatCompletionCreateParams).messages.some(
														(m) =>
															m.role === "user" &&
															m.content === "Clean retry browser fixture",
													),
												).length
												if (attempts === 1) {
													yield {
														choices: [
															{ index: 0, delta: { reasoning_content: "!".repeat(64) } },
														],
													}
													return
												}
												await new Promise((resolve) => setTimeout(resolve, 1000))
												yield {
													choices: [
														{
															index: 0,
															delta: { content: "Browser retry recovered cleanly." },
															finish_reason: "stop",
														},
													],
												}
												return
											}
											const templateTest = params.messages.some(
												(m) =>
													m.role === "user" &&
													typeof m.content === "string" &&
													m.content.includes("template-continuation"),
											)
											const continued = params.messages.some(
												(m) => m.role === "tool" && m.tool_call_id === "template-read",
											)
											if (templateTest && !continued) {
												yield {
													choices: [
														{
															index: 0,
															delta: {
																tool_calls: [
																	{
																		index: 0,
																		id: "template-read",
																		type: "function",
																		function: {
																			name: "presence_read",
																			arguments: "{}",
																		},
																	},
																],
															},
															finish_reason: null,
														},
													],
												}
												writeFileSync(
													join(root, "CONTEXT.md"),
													"Second template {{SOUL}} Discovery: {{DISCOVERY_TOOL_NAMES}}\n{{CHAT_MESSAGES}}\n",
												)
												yield {
													choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
												}
												return
											}
											const reply = templateTest
												? "Template continuation complete"
												: '[COMPACTED]\n[clara_source session_id="chat" message_id=999]\n[REASONING COMPACTED]\nInspector test reply'
											for (const content of reply)
												yield {
													choices: [
														{
															index: 0,
															delta: { content },
															finish_reason: null,
														},
													],
												}
										},
									}
								: { choices: [{ message: { content: "Inspector chat" } }] },
						)
					},
				},
			},
		}),
	}))
	const { saveIdentity } = await import("$lib/server/core/identity")
	await saveIdentity("soul", "Inspector SOUL", 0, "user-1")
	await saveIdentity("user", "Inspector USER", 0, "user-1")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { presenceStore } = await import("$lib/server/presence/store")
	const { legacyPresence } = await import("$lib/server/presence/test-fixtures")
	runWithUserContext("user-1", () => {
		presenceStore().write("Older inspector presence", "older", 1000)
		for (let i = 0; i < 12; i++) {
			presenceStore().write(`Latest inspector presence ${i}`, `latest-${i}`, 2000 + i)
			legacyPresence(presenceStore(), `Latest inspector presence ${i}`, `legacy-duplicate-${i}`, 4000 + i)
		}
	})
	const { saveDeviceSettings, saveUserPreferences } = await import("$lib/server/core/settings")
	saveDeviceSettings({
		contextSize: 262144,
		defaultModel: "inspector",
		llmBaseUrl: "http://127.0.0.1:1/v1",
		llmApiKey: "local",
		mcpServers: [],
		presenceContextMessages: 1,
		memoryStore: {},
	})
	await runWithUserContext("user-1", () => saveUserPreferences({ workspace: root }))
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
	;(await import("$lib/server/chat/message-queue")).stopChatMessageQueue()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await (await import("$lib/server/integrations/mcp-pool")).__resetPoolForTests()
	if (root) rmSync(root, { recursive: true, force: true })
	for (const name of [
		"$lib/server/core/paths",
		"$lib/server/memory/context",
		"$lib/server/memory/vocabulary-context",
		"$lib/server/integrations/llm",
	])
		vi.doUnmock(name)
})
it("shows clean automatic loop recovery in the browser and persists only the successful reply", async () => {
	await page.goto("/app/chat")
	const created = page.waitForResponse(
		(r) => new URL(r.url()).pathname === "/api/sessions" && r.request().method() === "POST",
	)
	await page.getByRole("button", { name: "New chat", exact: true }).click()
	const session = (await (await created).json()) as { id: string }
	await page.getByLabel("Message", { exact: true }).fill("Clean retry browser fixture")
	await page.getByRole("button", { name: "Send", exact: true }).click()
	await expect.poll(() => page.locator("body").textContent()).toContain("Retrying · attempt 2")
	await expect
		.poll(() => page.locator(".chat-message-stack").textContent())
		.toContain("Browser retry recovered cleanly.")
	const saved = await (await context.request.get(`/api/sessions/${session.id}/messages`)).text()
	expect(saved).not.toContain("!!!")
	expect(saved).not.toContain("Runtime recovery")
	const sent = requests.filter((r) =>
		(r as OpenAI.Chat.ChatCompletionCreateParams).messages.some(
			(m) => m.role === "user" && m.content === "Clean retry browser fixture",
		),
	)
	expect(sent).toHaveLength(2)
	expect(sent[1]).toEqual(sent[0])
	await page.reload()
	await expect
		.poll(() => page.locator(".chat-message-stack").textContent())
		.toContain("Browser retry recovered cleanly.")
	expect(await page.locator(".chat-message-stack").textContent()).not.toContain("!!!")
})
it("inspects the actual sent request and a fresh preview, persists the presence setting and never generates from inspection", async () => {
	await page.goto("/app/chat")
	const created = page.waitForResponse(
		(r) => new URL(r.url()).pathname === "/api/sessions" && r.request().method() === "POST",
	)
	await page.getByRole("button", { name: "New chat", exact: true }).click()
	const session = (await (await created).json()) as { id: string }
	await page.getByLabel("Message", { exact: true }).fill("Inspector original request")
	await page.getByRole("button", { name: "Send", exact: true }).click()
	await expect.poll(() => page.locator("body").textContent(), { timeout: 10000 }).toContain("Inspector test reply")
	expect(await page.locator(".chat-message.assistant").textContent()).not.toContain("[COMPACTED]")
	const stored = await (await context.request.get(`/api/sessions/${session.id}/messages`)).text()
	expect(stored).toContain("Inspector original request")
	expect(stored).toContain("Inspector test reply")
	expect(stored).not.toContain("[COMPACTED]")
	expect(stored).not.toContain("clara_source")
	expect(stored).not.toContain('"kind":"context_state"')
	const response = await context.request.get(`/api/sessions/${session.id}/context`)
	const { snapshot } = (await response.json()) as { snapshot: ChatContextSnapshot }
	const sent = requests.find((r) => JSON.stringify(r).includes("Inspector original request"))
	expect(snapshot.request).toEqual(sent)
	expect(snapshot.template?.kind).toBe("default")
	expect(snapshot.template?.path).toMatch(/data\/CONTEXT\.md$/)
	const system = JSON.stringify(snapshot.request.messages[0])
	expect(system).toContain("Inspector SOUL")
	expect(system).toContain("Inspector USER")
	expect(system).toContain("Automatically recalled memories")
	expect(system).not.toContain("Inspector vocabulary")
	expect(system).not.toContain("Latest inspector presence")
	const state = snapshot.request.messages.at(-1) as { role: string; name: string; content: string }
	expect(state).toMatchObject({ role: "system", name: "clara_runtime" })
	const stateContent = JSON.parse(state.content.split("\n")[1]) as { kind: string; content: string }
	expect(stateContent.kind).toBe("context_state")
	expect(stateContent.content).toContain("Inspector vocabulary")
	expect(stateContent.content).toContain("Latest inspector presence")
	expect(stateContent.content).not.toContain("Older inspector presence")
	expect(system).not.toContain("Older inspector presence")
	const before = requests.length
	await page.getByRole("button", { name: "Inspect Clara’s context" }).click()
	await expect.poll(() => page.getByRole("heading", { name: "1 · system" }).count()).toBe(1)
	expect(await page.locator(".context-inspector-text").first().textContent()).toBe(
		(snapshot.request.messages[0] as { content: string }).content,
	)
	await expect.poll(() => page.getByText(/Template: default/).isVisible()).toBe(true)
	await page.screenshot({ path: "/tmp/clara-context-inspector.png", fullPage: true })
	await page.getByText("Current preview", { exact: true }).click()
	await expect.poll(() => page.locator(".context-inspector-entry").last().textContent()).toContain("max_tokens")
	await expect
		.poll(() => page.locator(".context-inspector-entry").allTextContents())
		.toContainEqual(expect.stringContaining("Inspector test reply"))
	expect(requests).toHaveLength(before)
	await page.keyboard.press("Escape")
	await page.goto("/app/settings")
	await page.getByRole("tab", { name: "Identity", exact: true }).click()
	const countField = page.getByLabel("Presence messages in context", { exact: true })
	await countField.click()
	await countField.press("ControlOrMeta+A")
	await countField.pressSequentially("12")
	const savingTwelve = page.waitForResponse(
		(r) => new URL(r.url()).pathname === "/api/settings/device" && r.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Save", exact: true }).click()
	const savedTwelve = await savingTwelve
	expect(savedTwelve.request().postDataJSON()).toMatchObject({ presenceContextMessages: 12 })
	expect(savedTwelve.ok()).toBe(true)
	expect(await (await context.request.get("/api/settings")).json()).toMatchObject({ presenceContextMessages: 12 })
	await page.reload()
	await page.getByRole("tab", { name: "Identity", exact: true }).click()
	expect(await countField.inputValue()).toBe("12")
	const twelvePreview = (await (
		await context.request.get(`/api/sessions/${session.id}/context?source=preview`)
	).json()) as { snapshot: ChatContextSnapshot }
	expect(JSON.stringify(twelvePreview.snapshot.request).match(/Latest inspector presence /g)).toHaveLength(12)
	expect(requests).toHaveLength(before)
	await countField.fill("0")
	const saved = page.waitForResponse(
		(r) => new URL(r.url()).pathname === "/api/settings/device" && r.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Save", exact: true }).click()
	expect((await saved).ok()).toBe(true)
	await page.reload()
	await page.getByRole("tab", { name: "Identity", exact: true }).click()
	expect(await page.getByLabel("Presence messages in context", { exact: true }).inputValue()).toBe("0")
	const preview = (await (
		await context.request.get(`/api/sessions/${session.id}/context?source=preview`)
	).json()) as { snapshot: ChatContextSnapshot }
	expect(JSON.stringify(preview.snapshot.request)).not.toContain("Latest inspector presence")
	expect(JSON.stringify(preview.snapshot.request)).toContain("Saved presence entries are not included")
	expect(preview.snapshot.request.messages.slice(0, -1)).toEqual(twelvePreview.snapshot.request.messages.slice(0, -1))
	expect(preview.snapshot.request.messages.at(-1)).not.toEqual(twelvePreview.snapshot.request.messages.at(-1))
	expect(
		preview.snapshot.request.messages.filter(
			(m) =>
				typeof (m as { content?: unknown }).content === "string" &&
				(m as { content: string }).content.includes('"kind":"context_state"'),
		),
	).toHaveLength(1)
	expect(requests).toHaveLength(before)
})

it("previews recent results and older retrieval instructions while opening a chat backfills only its own summaries", async () => {
	const compaction = await import("$lib/server/chat/compaction")
	const { startChatCompaction, stopChatCompaction } = await import("$lib/server/chat/compaction-service")
	const { chatStore } = await import("$lib/server/chat/file-store")
	const { readCompactRecord } = await import("$lib/server/chat/compact-view")
	const { chatToolResultId } = await import("$lib/server/chat/tool-result-reference")
	const { loadDeviceSettings, saveDeviceSettings } = await import("$lib/server/core/settings")
	const originalCompaction = resolveChatCompaction(loadDeviceSettings().chatCompaction)
	saveDeviceSettings({ ...loadDeviceSettings(), chatCompaction: { ...originalCompaction, recentMessages: 10 } })
	const subconcious = vi
		.spyOn(compaction, "compactionSubconcious")
		.mockResolvedValue({ output: "Short summary.", finish_reason: "stop" })
	const old = (await (
		await context.request.post("/api/sessions", { data: { name: "Old chat to reopen" } })
	).json()) as { id: string }
	const dormant = (await (
		await context.request.post("/api/sessions", { data: { name: "Dormant chat" } })
	).json()) as { id: string }
	const prose = "Original visible conversation detail that remains available. ".repeat(15)
	await context.request.put(`/api/sessions/${old.id}/messages`, {
		data: {
			messages: [
				{ role: "user", content: prose },
				{
					role: "assistant",
					content: {
						version: 2,
						parts: [
							{ type: "text", text: "<think>PRIVATE_HISTORY_REASONING</think>" + prose },
							{
								type: "tool_call",
								id: "historical-call",
								name: "inspect",
								args: { secret: "PRIVATE_HISTORY_ARGS" },
							},
							{
								type: "tool_result",
								id: "historical-call",
								name: "inspect",
								result: "PRIVATE_HISTORY_RESULT",
							},
						],
					},
				},
			],
			expectedLastMessageId: null,
		},
	})
	await context.request.put(`/api/sessions/${dormant.id}/messages`, {
		data: { messages: [{ role: "user", content: prose }], expectedLastMessageId: null },
	})
	const source = structuredClone(chatStore("user-1").messages(old.id)).map(
		({ compact: _compact, actions: _actions, ...message }) => message,
	)
	const previewResponse = await context.request.get(`/api/sessions/${old.id}/context?source=preview`)
	expect(previewResponse.ok()).toBe(true)
	const preview = (await previewResponse.json()) as { snapshot: ChatContextSnapshot }
	const history = JSON.stringify(preview.snapshot.request.messages)
	for (const hidden of ["PRIVATE_HISTORY_REASONING", "PRIVATE_HISTORY_ARGS"]) expect(history).not.toContain(hidden)
	expect(history).toContain("PRIVATE_HISTORY_RESULT")
	expect(history).not.toContain('\\"kind\\":\\"tool_call\\"')
	expect(history).toContain("tool_result")
	expect(history).not.toContain('\\"kind\\":\\"reasoning\\"')
	expect(
		preview.snapshot.request.messages
			.filter((m) => (m as { role: string }).role === "assistant")
			.map((m) => (m as { content: unknown }).content),
	).not.toContain(expect.stringContaining("clara_runtime"))
	expect(history).toContain(prose)
	expect(
		preview.snapshot.request.messages.some(
			(m) => (m as { role: string }).role === "tool" || "tool_calls" in (m as object),
		),
	).toBe(false)
	saveDeviceSettings({ ...loadDeviceSettings(), chatCompaction: { ...originalCompaction, recentMessages: 0 } })
	const compactPreview = (await (
		await context.request.get(`/api/sessions/${old.id}/context?source=preview`)
	).json()) as { snapshot: ChatContextSnapshot }
	const compactHistory = JSON.stringify(compactPreview.snapshot.request.messages)
	expect(compactHistory).not.toContain("PRIVATE_HISTORY_RESULT")
	expect(compactHistory).toContain("read_tool_result")
	expect(compactHistory).toContain(chatToolResultId(source[1].id, "historical-call"))
	const before = requests.length
	try {
		startChatCompaction()
		await page.evaluate((id) => localStorage.setItem("clara.activeSessionId", id), old.id)
		const queued = page.waitForResponse(
			(r) =>
				new URL(r.url()).pathname === `/api/sessions/${old.id}/compaction` && r.request().method() === "POST",
		)
		await page.goto("/app/chat")
		expect(await (await queued).json()).toEqual({ queued: true })
		await expect.poll(() => subconcious.mock.calls.length, { timeout: 10000 }).toBe(2)
		const rows = chatStore("user-1").messages(old.id)
		const prepared = rows.map((m) => readCompactRecord(chatStore("user-1").directory, old.id, m))
		expect(prepared.every(Boolean)).toBe(true)
		expect(prepared[1]!.createdAt).toBeLessThan(prepared[0]!.createdAt)
		expect(
			readCompactRecord(chatStore("user-1").directory, dormant.id, chatStore("user-1").messages(dormant.id)[0]),
		).toBeNull()
		expect(
			chatStore("user-1")
				.messages(old.id)
				.map(({ compact: _compact, actions: _actions, ...message }) => message),
		).toEqual(source)
		await expect.poll(() => page.locator(".chat-message.assistant").textContent()).toContain(prose.trim())
		expect(await page.locator(".chat-message.assistant").textContent()).not.toContain("[COMPACTED]")
		expect(requests).toHaveLength(before)
	} finally {
		saveDeviceSettings({ ...loadDeviceSettings(), chatCompaction: originalCompaction })
		await stopChatCompaction()
		subconcious.mockRestore()
		await context.request.delete(`/api/sessions/${old.id}`)
		await context.request.delete(`/api/sessions/${dormant.id}`)
	}
})

it("refreshes an override during a native tool continuation and keeps captured provenance independent of later edits", async () => {
	const override = join(root, "CONTEXT.md")
	writeFileSync(override, "First template {{SOUL}} Discovery: {{DISCOVERY_TOOL_NAMES}}\n{{CHAT_MESSAGES}}\n")
	const session = (await (
		await context.request.post("/api/sessions", { data: { name: "Template continuation" } })
	).json()) as { id: string }
	const before = requests.length
	try {
		await page.evaluate((id) => localStorage.setItem("clara.activeSessionId", id), session.id)
		await page.goto("/app/chat")
		await page.getByLabel("Message", { exact: true }).fill("template-continuation")
		await page.getByRole("button", { name: "Send", exact: true }).click()
		await expect
			.poll(() => page.locator(".chat-message.assistant").allTextContents(), { timeout: 10000 })
			.toContainEqual(expect.stringContaining("Template continuation complete"))
		const actual = requests
			.slice(before)
			.filter((r) => (r as { stream?: boolean }).stream) as OpenAI.Chat.ChatCompletionCreateParamsStreaming[]
		expect(actual).toHaveLength(2)
		expect(actual[0].messages[0].content).toBe('First template Inspector SOUL Discovery: ["tools_list"]')
		expect(actual[1].messages[0].content).toBe('Second template Inspector SOUL Discovery: ["tools_list"]')
		expect(
			actual[1].messages.filter(
				(m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "template-read"),
			),
		).toHaveLength(1)
		expect(actual[1].messages.filter((m) => m.role === "tool" && m.tool_call_id === "template-read")).toHaveLength(
			1,
		)
		const captured = (await (await context.request.get(`/api/sessions/${session.id}/context`)).json()) as {
			snapshot: ChatContextSnapshot
		}
		expect(captured.snapshot.request).toEqual(actual[1])
		expect(captured.snapshot.template).toMatchObject({ kind: "override", path: override })
		const oldHash = captured.snapshot.template!.sha256
		writeFileSync(override, "Third template {{SOUL}} Discovery: {{DISCOVERY_TOOL_NAMES}}\n{{CHAT_MESSAGES}}\n")
		const preview = (await (
			await context.request.get(`/api/sessions/${session.id}/context?source=preview`)
		).json()) as { snapshot: ChatContextSnapshot }
		expect((preview.snapshot.request.messages[0] as { content: string }).content).toBe(
			'Third template Inspector SOUL Discovery: ["tools_list"]',
		)
		expect(preview.snapshot.template?.sha256).not.toBe(oldHash)
		const retained = (await (await context.request.get(`/api/sessions/${session.id}/context`)).json()) as {
			snapshot: ChatContextSnapshot
		}
		expect(retained.snapshot).toEqual(captured.snapshot)
		writeFileSync(override, "{{UNKNOWN}}\n{{CHAT_MESSAGES}}\n")
		const invalid = await context.request.get(`/api/sessions/${session.id}/context?source=preview`)
		expect(invalid.status()).toBe(503)
		expect(await invalid.text()).toContain("Unknown placeholder")
		rmSync(override)
		const restored = (await (
			await context.request.get(`/api/sessions/${session.id}/context?source=preview`)
		).json()) as { snapshot: ChatContextSnapshot }
		expect(restored.snapshot.template?.kind).toBe("default")
		expect(requests.slice(before).filter((r) => (r as { stream?: boolean }).stream)).toHaveLength(2)
	} finally {
		rmSync(override, { force: true })
		await context.request.delete(`/api/sessions/${session.id}`)
	}
})
