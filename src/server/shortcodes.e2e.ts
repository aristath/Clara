import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type OpenAI from "openai"
import { contentText, type MessageContent } from "@clara/shared"

let directory: string,
	server: ServerType,
	browser: Browser,
	context: BrowserContext,
	baseURL: string,
	cookie = ""
let modelOutput = "<pulse/><aside>Visible shortcode content.</aside> Finished."
let continuationOutput: string | undefined
let nativeCall: { name: string; arguments: string } | undefined
const requests: OpenAI.Chat.ChatCompletionCreateParams[] = []
const soundPlayback = vi.hoisted(() => ({ play: vi.fn(), stop: vi.fn(), wait: vi.fn().mockResolvedValue(undefined) }))
const pulse = {
	description: "Set a test status",
	has_content: false,
	show_content: false,
	props: { text: { type: "string", default: "Shortcode initial status" } },
	tool_call: "set_status",
	tool_call_args: { text: "$props.text" },
}
async function api(path: string, init?: RequestInit) {
	return fetch(baseURL + path, { ...init, headers: { cookie, "content-type": "application/json", ...init?.headers } })
}
async function waitFor(check: () => Promise<boolean>) {
	const deadline = Date.now() + 15000
	while (Date.now() < deadline) {
		if (await check()) return
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
	throw new Error("Timed out waiting for shortcode result")
}
beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "clara-shortcodes-e2e-"))
	mkdirSync(join(directory, "shortcodes"))
	writeFileSync(join(directory, "shortcodes/presence.json"), readFileSync("data/shortcodes/presence.json"))
	writeFileSync(join(directory, "shortcodes/remember.json"), readFileSync("data/shortcodes/remember.json"))
	writeFileSync(join(directory, "shortcodes/pulse.json"), JSON.stringify(pulse))
	writeFileSync(
		join(directory, "shortcodes/aside.json"),
		JSON.stringify({
			description: "Read shortcode documentation and show this text",
			has_content: true,
			show_content: true,
			props: { path: { type: "string", default: "shortcodes.md" } },
			tool_call: "read_doc",
			tool_call_args: { path: "$props.path" },
		}),
	)
	vi.resetModules()
	vi.doMock("$lib/server/integrations/sound-renderer", async (original) => ({
		...(await original<typeof import("$lib/server/integrations/sound-renderer")>()),
		playSoundSequence: soundPlayback.play,
		stopSoundPlayback: soundPlayback.stop,
	}))
	vi.doMock("$lib/server/integrations/breathing", async (original) => ({
		...(await original<typeof import("$lib/server/integrations/breathing")>()),
		waitForResponseSoundLoop: soundPlayback.wait,
	}))
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		PLAYBOOKS_DIR: join(directory, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/llm/loop-protected-chat", async (original) => ({
		...(await original<typeof import("$lib/server/llm/loop-protected-chat")>()),
		createLoopProtectedChatCompletion: () => ({}),
		streamLoopProtectedChatCompletion: (_client: unknown, request: OpenAI.Chat.ChatCompletionCreateParams) => {
			requests.push(request)
			const text = modelOutput
			const call = nativeCall
			nativeCall = undefined
			if (continuationOutput !== undefined) {
				modelOutput = continuationOutput
				continuationOutput = undefined
			}
			return {
				async *[Symbol.asyncIterator]() {
					await Promise.resolve()
					if (call) {
						yield {
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{ index: 0, id: "mistaken-inline-call", type: "function", function: call },
										],
									},
									finish_reason: "tool_calls",
								},
							],
						}
						return
					}
					for (const content of text) yield { choices: [{ index: 0, delta: { content } }] }
				},
			}
		},
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: createApp().fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ")
	expect(
		(
			await api("/api/settings/device", {
				method: "POST",
				body: JSON.stringify({
					contextSize: 262144,
					defaultModel: "e2e-model",
					llmBaseUrl: "http://localhost:9",
					llmApiKey: "e2e-key",
					mcpServers: [],
					memoryStore: { userId: "user-1", collectionName: "shortcode-records" },
					memoryContext: { enabled: false },
				}),
			})
		).ok,
	).toBe(true)
	expect(
		(
			await api("/api/settings/user-preferences", {
				method: "POST",
				body: JSON.stringify({ workspace: directory }),
			})
		).ok,
	).toBe(true)
})
afterAll(async () => {
	await (await import("$lib/server/chat/follow-ups")).stopFollowUps()
	const { stopChatMessageQueue } = await import("$lib/server/chat/message-queue")
	stopChatMessageQueue()
	await (await import("$lib/server/tools/jobs/service")).stopToolJobs()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (directory) rmSync(directory, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/llm/loop-protected-chat")
	vi.doUnmock("$lib/server/integrations/sound-renderer")
})
it("executes arbitrary JSON recipes, renders their projection in the browser, reloads without replay and refreshes instructions", async () => {
	continuationOutput = ""
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "shortcode-e2e" }) })
	).json()) as { id: string }
	const send = () =>
		api("/api/chat", {
			method: "POST",
			body: JSON.stringify({
				sessionId,
				messages: [
					{ role: "user", content: { version: 1, parts: [{ type: "text", text: "Use your shortcodes." }] } },
				],
			}),
		})
	const response = await send()
	expect(response.ok).toBe(true)
	const stream = await response.text()
	expect(stream).not.toContain('"type":"error"')
	expect(requests).toHaveLength(2)
	expect(requests[0].tools?.map((t) => (t.type === "function" ? t.function.name : ""))).toEqual(["tools_list"])
	const system = requests[0].messages[0].content as string
	expect(system).toContain("Minimal: <pulse/>")
	expect(system).toContain('default="Shortcode initial status"')
	expect(system).toContain("To create or change an inline element, use shortcode_recipes.")
	expect(system).toContain('tools_list({"group":"shortcodes"}) if needed.')
	const rows = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
		role: string
		content: MessageContent
	}[]
	const assistant = rows.find((row) => row.role === "assistant")!
	expect(contentText(assistant.content)).toBe("Visible shortcode content. Finished.")
	expect(assistant.content.parts.filter((p) => p.type === "tool_call")).toHaveLength(2)
	expect(assistant.content.parts.find((p) => p.type === "tool_call")).toMatchObject({
		shortcode: { name: "pulse", raw: "<pulse/>" },
	})
	await waitFor(async () =>
		JSON.stringify(await (await api("/api/status")).json()).includes("Shortcode initial status"),
	)
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
	const jobsBefore = runWithUserContext("user-1", () => getToolJobExecutor().store.list().length)
	const page = await context.newPage()
	await page.goto(`/app/chat?session=${encodeURIComponent(sessionId)}`)
	await page.getByText("Visible shortcode content. Finished.", { exact: false }).waitFor()
	await page.getByText("<pulse> ✓", { exact: true }).waitFor()
	await page.getByText("<aside> ✓", { exact: true }).waitFor()
	expect(await page.locator(".tool-details").allTextContents()).toEqual(["<pulse> ✓", "<aside> ✓"])
	expect(await page.locator("body").innerText()).not.toContain("<pulse/>")
	await page.reload()
	await page.getByText("Visible shortcode content. Finished.", { exact: false }).waitFor()
	expect(runWithUserContext("user-1", () => getToolJobExecutor().store.list().length)).toBe(jobsBefore)
	writeFileSync(
		join(directory, "shortcodes/pulse.json"),
		JSON.stringify({ ...pulse, props: { text: { type: "string", default: "Shortcode updated status" } } }),
	)
	modelOutput = "<pulse"
	const next = await send()
	expect(await next.text()).not.toContain('"type":"error"')
	expect(requests).toHaveLength(3)
	expect(requests[2].messages[0].content).toContain('default="Shortcode updated status"')
	expect(requests[2].messages.some((message) => "tool_calls" in message)).toBe(false)
	expect(requests[2].messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")).toContain(
		'"kind":"inline_action_result","name":"pulse"',
	)
	await waitFor(async () =>
		JSON.stringify(await (await api("/api/status")).json()).includes("Shortcode updated status"),
	)
	await page.close()
})

it("records visible and hidden memories during one generation and reloads their attributed receipts", async () => {
	const session = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "remember-e2e" }) })
	).json()) as { id: string }
	const before = requests.length
	const visible = "John prefers illustrated library books."
	const hidden = "Mary recommended an astronomy book."
	modelOutput = `I remember <remember>${visible}</remember>
Thank you. <remember hidden="true">${hidden}</remember> That sounds lovely.`
	continuationOutput = ""
	const response = await api("/api/chat", {
		method: "POST",
		body: JSON.stringify({
			sessionId: session.id,
			messages: [
				{
					role: "user",
					content: { version: 1, parts: [{ type: "text", text: "Use both forms of remembering." }] },
				},
			],
		}),
	})
	expect(response.ok).toBe(true)
	const stream = await response.text()
	expect(stream).not.toContain('"type":"error"')
	expect(requests.length - before).toBe(2)
	expect(requests[before].messages[0].content).toContain("Keep each memory understandable on its own.")
	const rows = (await (await api(`/api/sessions/${session.id}/messages`)).json()) as {
		id: number
		role: string
		content: MessageContent
	}[]
	const assistant = rows.find((r) => r.role === "assistant")!
	expect(contentText(assistant.content)).toBe(`I remember ${visible}
Thank you.  That sounds lovely.`)
	const parts = assistant.content.parts.filter((p) => p.type === "tool_call")
	expect(parts).toHaveLength(2)
	expect(parts[1]).toMatchObject({
		name: "memory_record",
		shortcode: { name: "remember", raw: expect.stringContaining('hidden="true"') as string },
	})
	const list = (await (await api("/api/memory/memories")).json()) as {
		items: { id: string; content: string; title?: string; hash: string; sources: Record<string, unknown>[] }[]
	}
	expect(list.items).toHaveLength(2)
	expect(list.items.map((m) => m.content).sort()).toEqual([visible, hidden].sort())
	for (const memory of list.items) {
		expect(memory.title).toBeUndefined()
		expect(memory.sources).toEqual([
			expect.objectContaining({
				role: "assistant",
				session_id: session.id,
				message_id: assistant.id,
				invocation_id: expect.any(String) as string,
			}),
		])
	}
	const page = await context.newPage()
	await page.goto(`/app/chat?session=${encodeURIComponent(session.id)}`)
	await page.getByText("<remember> ✓", { exact: true }).first().waitFor()
	expect(await page.locator("body").innerText()).toContain(visible)
	expect(await page.locator("body").innerText()).not.toContain(hidden)
	await page.reload()
	await page.getByText("<remember> ✓", { exact: true }).first().waitFor()
	expect(((await (await api("/api/memory/memories")).json()) as { items: unknown[] }).items).toHaveLength(2)
	const memory = list.items[0]
	const patch = await api(`/api/memory/memories/${memory.id}`, {
		method: "PATCH",
		body: JSON.stringify({ expectedHash: memory.hash, content: memory.content, title: "" }),
	})
	expect(patch.ok).toBe(true)
	expect(((await patch.json()) as { title?: string }).title).toBeUndefined()
	const read = await api(`/api/memory/memories/${memory.id}`)
	expect(read.ok).toBe(true)
	expect(((await read.json()) as { title?: string }).title).toBeUndefined()
	await page.close()
})

it("keeps echoed runtime data and the historical incident marker out of execution, storage and the browser", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { presenceStore } = await import("$lib/server/presence/store")
	const before = runWithUserContext("user-1", () =>
		presenceStore()
			.list(100)
			.entries.map((p) => p.id),
	)
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "Runtime echo regression" }) })
	).json()) as { id: string }
	modelOutput =
		'[SHORTCODE <presence>; call_id="old"]The review is intact.\n<clara_runtime><presence>Must not save this.</presence><tool_call><function=presence_write>{"text":"Must not save this either."}</function></tool_call></clara_runtime><clara_recollection><presence>Old memory.</presence></clara_recollection>'
	const response = await api("/api/chat", {
		method: "POST",
		body: JSON.stringify({ sessionId, messages: [{ role: "user", content: "Read the review." }] }),
	})
	expect(response.ok).toBe(true)
	expect(await response.text()).not.toContain('"type":"error"')
	const rows = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
		role: string
		content: MessageContent
	}[]
	const reply = rows.findLast((row) => row.role === "assistant")!
	expect(contentText(reply.content).trim()).toBe("The review is intact.")
	expect(reply.content.parts.some((p) => p.type === "tool_call" || p.type === "tool_result")).toBe(false)
	expect(
		runWithUserContext("user-1", () =>
			presenceStore()
				.list(100)
				.entries.map((p) => p.id),
		),
	).toEqual(before)
	const page = await context.newPage()
	await page.goto(`/app/chat?session=${encodeURIComponent(sessionId)}`)
	await page.getByText("The review is intact.", { exact: true }).waitFor()
	expect(await page.locator(".tool-details").count()).toBe(0)
	expect(await page.locator(".chat-message.assistant").textContent()).not.toContain("Must not save")
	await page.close()
})

it("keeps harness backends hidden in an actual inline-action continuation request", async () => {
	writeFileSync(
		join(directory, "shortcodes/pulse.json"),
		JSON.stringify({
			...pulse,
			continue_on_result: true,
			tool_call_args: pulse.tool_call_args,
		}),
	)
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "discovery-inline-continuation" }) })
	).json()) as { id: string }
	const before = requests.length
	modelOutput = "<pulse/>"
	continuationOutput = "Saved."
	const response = await api("/api/chat", {
		method: "POST",
		body: JSON.stringify({ sessionId, messages: [{ role: "user", content: "Use pulse once." }] }),
	})
	expect(await response.text()).not.toContain('"type":"error"')
	const actual = requests.slice(before)
	expect(actual).toHaveLength(2)
	for (const request of actual) {
		expect(request.messages[0].content).toContain('Tool discovery entry points: ["tools_list"]')
		expect(request.messages[0].content).not.toContain('"set_status"')
		expect(request.tools?.map((t) => (t.type === "function" ? t.function.name : ""))).toEqual(["tools_list"])
		expect(request.tools?.some((t) => t.type === "function" && t.function.name === "tools_list")).toBe(true)
	}
	expect(actual[1].messages.some((m) => "name" in m && m.name === "shortcode_receipt")).toBe(true)
	const preview = (await (await api(`/api/sessions/${sessionId}/context?source=preview`)).json()) as {
		snapshot: { request: OpenAI.Chat.ChatCompletionCreateParams }
	}
	expect(preview.snapshot.request.messages[0].content).toContain('Tool discovery entry points: ["tools_list"]')
	expect(preview.snapshot.request.tools?.some((t) => t.type === "function" && t.function.name === "set_status")).toBe(
		false,
	)
})

it.each(["pulse", 'pulse text="Recovered inline action"/'])(
	"corrects a mistaken native call %s, then executes only the recovered inline element",
	async (name) => {
		writeFileSync(
			join(directory, "shortcodes/pulse.json"),
			JSON.stringify(name === "pulse" ? pulse : { ...pulse, has_content: true, content_required: false }),
		)
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
		const jobCount = (id: string) =>
			runWithUserContext(
				"user-1",
				() =>
					getToolJobExecutor()
						.store.listMetadata()
						.filter((job) => job.owner.sessionId === id).length,
			)
		const { id: sessionId } = (await (
			await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "Native inline correction" }) })
		).json()) as { id: string }
		const before = requests.length
		nativeCall = { name, arguments: '{"_execution":{"mode":"async"}}' }
		modelOutput = ""
		continuationOutput = '<pulse text="Recovered inline action"/>Done.'
		const response = await api("/api/chat", {
			method: "POST",
			body: JSON.stringify({ sessionId, messages: [{ role: "user", content: "Set the status." }] }),
		})
		expect(await response.text()).not.toContain('"type":"error"')
		const actual = requests.slice(before)
		expect(actual).toHaveLength(2)
		for (const request of actual) {
			expect(request.tools?.map((tool) => (tool.type === "function" ? tool.function.name : ""))).toEqual([
				"tools_list",
			])
		}
		const correction = actual[1].messages.find(
			(m) => m.role === "tool" && m.tool_call_id === "mistaken-inline-call",
		)
		expect(correction?.content).toContain("Nothing was executed. The <pulse> inline element is available")
		if (name === "pulse") expect(correction?.content).toContain("All properties are optional and have defaults")
		else expect(correction?.content).toContain('Write: <pulse text="Recovered inline action"/>')
		await waitFor(async () =>
			JSON.stringify(await (await api("/api/status")).json()).includes("Recovered inline action"),
		)
		await expect.poll(() => jobCount(sessionId)).toBe(0)
		const rows = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
			role: string
			content: MessageContent
		}[]
		const parts = rows.filter((row) => row.role === "assistant").flatMap((row) => row.content.parts)
		expect(parts).toContainEqual(expect.objectContaining({ type: "tool_result", name, isError: true }))
		expect(parts.filter((part) => part.type === "tool_call" && part.shortcode?.name === "pulse")).toHaveLength(1)
	},
)

it("starts a new thought from the visible button without a user turn, preserves receipts, and accepts an immediate stop", async () => {
	writeFileSync(join(directory, "shortcodes/pulse.json"), JSON.stringify(pulse))
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "New thought experiment" }) })
	).json()) as { id: string }
	await api(`/api/sessions/${sessionId}/messages`, {
		method: "POST",
		body: JSON.stringify({ role: "user", content: "An earlier conversation" }),
	})
	const previousThinking = "The changing garden leaves me curious about spring. <pulse/>"
	modelOutput = `<think>${previousThinking}</think><pulse/>The garden has changed with the seasons.`
	expect(
		await (await api("/api/chat", { method: "POST", body: JSON.stringify({ sessionId, messages: [] }) })).text(),
	).not.toContain('"type":"error"')
	await waitFor(async () =>
		JSON.stringify(await (await api(`/api/sessions/${sessionId}/messages`)).json()).includes(
			'"status":"completed"',
		),
	)
	const before = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
		id: number
		read_token?: string
		role: string
		content: MessageContent
	}[]
	const requestCount = requests.length
	modelOutput = "<think>A new seasonal question</think>I wonder what the garden will look like next spring."
	const page = await context.newPage()
	try {
		await page.goto(`/app/chat?session=${encodeURIComponent(sessionId)}`)
		await page.locator(".chat-message.assistant").waitFor()
		const save = page.waitForResponse(
			(response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/chat",
		)
		await page.getByRole("button", { name: "New thought", exact: true }).click()
		expect((await save).ok()).toBe(true)
		await page.getByText("I wonder what the garden will look like next spring.", { exact: true }).waitFor()
		const request = requests[requestCount] as OpenAI.Chat.ChatCompletionCreateParams & {
			continue_final_message?: boolean
			add_generation_prompt?: boolean
		}
		expect(request.continue_final_message).toBe(false)
		expect(request.add_generation_prompt).toBe(true)
		expect(request).toHaveProperty("chat_template_kwargs.enable_thinking", true)
		expect(request).toHaveProperty("chat_template_kwargs.preserve_thinking", true)
		expect(request.messages[0].role).toBe("system")
		expect(request.messages[0].content).not.toContain("No new user message has arrived.")
		expect(request.messages.at(-1)).toMatchObject({
			role: "system",
			name: "clara_control",
			content: expect.stringContaining("No new user message has arrived.") as unknown,
		})
		expect(JSON.stringify(requests[requestCount - 1].messages)).not.toContain("No new user message has arrived.")
		expect(request.messages.find((message) => message.role === "assistant")).toHaveProperty(
			"reasoning",
			previousThinking,
		)
		expect(
			request.messages
				.filter((message) => message.role === "assistant")
				.map((message) => (typeof message.content === "string" ? message.content : ""))
				.join(""),
		).toBe("The garden has changed with the seasons.")
		expect(request.messages.filter((message) => message.role === "user" && !("name" in message))).toHaveLength(1)
		expect(requests.length).toBe(requestCount + 1)
		const after = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as typeof before
		// Reading the reply clears transport metadata without changing its saved content or tool receipts.
		const canonical = (messages: typeof before) => messages.map(({ read_token: _token, ...message }) => message)
		expect(canonical(after.slice(0, before.length))).toEqual(canonical(before))
		expect(after.filter((message) => message.role === "user")).toHaveLength(1)
		expect(
			after.flatMap((message) => message.content.parts).filter((part) => part.type === "tool_call"),
		).toHaveLength(1)
		await page.reload()
		await page.getByText("I wonder what the garden will look like next spring.", { exact: true }).waitFor()
		modelOutput = ""
		await page.getByRole("button", { name: "New thought", exact: true }).click()
		await page.getByText("No new thought.", { exact: true }).waitFor()
		expect(
			requests.at(-1)?.messages.find((message) => message.role === "assistant" && "reasoning" in message),
		).toHaveProperty("reasoning", "A new seasonal question")
		expect(canonical((await (await api(`/api/sessions/${sessionId}/messages`)).json()) as typeof before)).toEqual(
			canonical(after),
		)
		await page.setViewportSize({ width: 360, height: 844 })
		modelOutput = "A further thought."
		await page.getByRole("button", { name: "New thought", exact: true }).click()
		await page.getByText("A further thought.", { exact: true }).waitFor()
	} finally {
		await page.close()
	}
})

it("rejects new thoughts for stale targets and user messages without changing the transcript", async () => {
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "New thought validation" }) })
	).json()) as { id: string }
	await api(`/api/sessions/${sessionId}/messages`, {
		method: "POST",
		body: JSON.stringify({ role: "assistant", content: "An earlier response" }),
	})
	await api(`/api/sessions/${sessionId}/messages`, {
		method: "POST",
		body: JSON.stringify({ role: "user", content: "A newer question" }),
	})
	const before = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as { id: number }[]
	for (const message of before) {
		const response = await api("/api/chat", {
			method: "POST",
			body: JSON.stringify({ sessionId, messages: [], newThoughtMessageId: message.id }),
		})
		expect(response.status).toBe(409)
	}
	expect(await (await api(`/api/sessions/${sessionId}/messages`)).json()).toEqual(before)
})

it("keeps own-thought guidance after a new inline action's result", async () => {
	writeFileSync(
		join(directory, "shortcodes/pulse.json"),
		JSON.stringify({
			...pulse,
			continue_on_result: true,
			tool_call_args: pulse.tool_call_args,
		}),
	)
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "New thought action follow-up" }) })
	).json()) as { id: string }
	await api(`/api/sessions/${sessionId}/messages`, {
		method: "POST",
		body: JSON.stringify({ role: "assistant", content: "I was considering the garden." }),
	})
	const [original] = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as { id: number }[]
	const before = requests.length
	modelOutput = "<pulse/>"
	continuationOutput = "The new action completed."
	const response = await api("/api/chat", {
		method: "POST",
		body: JSON.stringify({ sessionId, messages: [], newThoughtMessageId: original.id }),
	})
	expect(await response.text()).not.toContain('"type":"error"')
	expect(requests.slice(before)).toHaveLength(2)
	expect(requests[before]).toHaveProperty("continue_final_message", false)
	expect(requests[before + 1]).toHaveProperty("continue_final_message", false)
	expect(requests[before].messages.at(-1)?.content).toContain("No new user message has arrived.")
	expect(requests[before + 1].messages.at(-1)?.content).toContain("No new user message has arrived.")
	expect(requests[before + 1].messages.filter((m) => "name" in m && m.name === "clara_control")).toHaveLength(1)
})

it("autoplays SFX once and recreates it from an amber chat button without modifying history", async () => {
	writeFileSync(join(directory, "shortcodes/sfx.json"), readFileSync("data/shortcodes/sfx.json"))
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { loadSoundCatalog, saveSoundCatalog } = await import("$lib/server/integrations/sound-library")
	await runWithUserContext("user-1", async () => {
		const catalog = await loadSoundCatalog()
		catalog.presets.push({
			name: "replay-laugh",
			description: "A brief laugh",
			sequence: "v1-laugh-short-01",
			enabled: true,
			loop: false,
		})
		await saveSoundCatalog(catalog)
	})
	soundPlayback.play.mockResolvedValue({ durationSeconds: 0.5, steps: [] })
	soundPlayback.stop.mockResolvedValue(undefined)
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "Replay a vocal sound" }) })
	).json()) as { id: string }
	modelOutput =
		'Here is **a laugh <sfx duration="20s">replay-laugh</sfx> in the middle** of a sentence.\n\nAnd a separate paragraph.'
	const response = await api("/api/chat", {
		method: "POST",
		body: JSON.stringify({
			sessionId,
			messages: [{ role: "user", content: { version: 1, parts: [{ type: "text", text: "Laugh, please." }] } }],
		}),
	})
	expect(await response.text()).not.toContain('"type":"error"')
	await waitFor(() => Promise.resolve(soundPlayback.play.mock.calls.length === 1))
	const page = await context.newPage()
	const pageErrors: string[] = []
	page.on("pageerror", (error) => pageErrors.push(error.message))
	try {
		await page.goto(`/app/chat?session=${encodeURIComponent(sessionId)}`)
		const play = page.getByRole("button", { name: "Replay sound on Clara: replay-laugh", exact: true })
		await play.waitFor()
		expect(soundPlayback.play).toHaveBeenCalledTimes(1)
		expect(await play.locator('[aria-hidden="true"]').textContent()).toBe("▶")
		expect(await page.locator(".sfx-sequence, .sfx-details-toggle, .sfx-detail-code").count()).toBe(0)
		async function checkInlineLayout() {
			expect(await page.locator(".chat-message.assistant .markdown-content > p").count()).toBe(2)
			expect(await page.locator(".markdown-segments, .inline-flow, .join-before, .join-after").count()).toBe(0)
			expect(await play.evaluate((button) => button.parentElement?.tagName)).toBe("STRONG")

			const geometry = await play.evaluate((button) => {
				const before = button.previousSibling!
				const after = button.nextSibling!
				const range = document.createRange()
				range.selectNodeContents(before)
				const left = range.getBoundingClientRect()
				range.selectNodeContents(after)
				const right = range.getClientRects()[0]
				range.selectNodeContents(button.closest("p")!.nextElementSibling!)
				const nextParagraph = range.getBoundingClientRect()
				const control = button.getBoundingClientRect()
				const style = getComputedStyle(button)
				return {
					nextParagraphTop: nextParagraph.top,
					leftTop: left.top,
					rightTop: right.top,
					top: control.top,
					height: control.height,
					lineHeight: parseFloat(style.lineHeight),
					fontSize: style.fontSize,
					proseFontSize: getComputedStyle(button.closest("p")!).fontSize,
					padding: style.padding,
					background: style.backgroundColor,
					display: style.display,
				}
			})
			expect(Math.abs(geometry.leftTop - geometry.top)).toBeLessThan(3)
			expect(Math.abs(geometry.rightTop - geometry.top)).toBeLessThan(3)
			expect(geometry.height).toBeLessThanOrEqual(geometry.lineHeight)
			expect(geometry.fontSize).toBe(geometry.proseFontSize)
			expect(geometry.padding).toBe("0px")
			expect(geometry.background).toBe("rgba(0, 0, 0, 0)")
			expect(geometry.display).toBe("inline")
			expect(geometry.nextParagraphTop - geometry.rightTop).toBeGreaterThan(geometry.lineHeight + 5)
		}
		await checkInlineLayout()

		const history: unknown = await (await api(`/api/sessions/${sessionId}/messages`)).json()
		const replayRequest = page.waitForRequest(
			(request) => request.url().includes("/api/audio/sounds/playback/") && request.method() === "POST",
		)
		await play.click()
		const request = (await replayRequest).postDataJSON() as {
			sequence: string
			duration: string
			playbackId: string
		}
		expect(request).toMatchObject({ sequence: "replay-laugh", duration: "20s" })
		expect(request.playbackId).toMatch(/^sfx-[a-z0-9-]+$/)
		await expect.poll(() => soundPlayback.play.mock.calls.length).toBe(2)
		await play.waitFor()
		expect(await (await api(`/api/sessions/${sessionId}/messages`)).json()).toEqual(history)
		await page.screenshot({ path: "/tmp/clara-sfx-inline-desktop.png", fullPage: true })
		await page.setViewportSize({ width: 390, height: 844 })
		await checkInlineLayout()
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
		await page.screenshot({ path: "/tmp/clara-sfx-inline-mobile.png", fullPage: true })
		await page.reload()
		await play.waitFor()
		expect(soundPlayback.play).toHaveBeenCalledTimes(2)
		expect(pageErrors).toEqual([])
		const malformed = await api("/api/audio/sounds/playback/bad%21id", { method: "DELETE" })
		expect(malformed.status).toBe(400)
		expect(soundPlayback.stop).not.toHaveBeenCalled()
		const stopped = await api(`/api/audio/sounds/playback/${request.playbackId}`, { method: "DELETE" })
		expect(stopped.ok).toBe(true)
		expect(soundPlayback.stop).toHaveBeenCalledWith(request.playbackId)
	} finally {
		await page.close()
	}
})

it("plays every SFX in response order and waits for a breathing loop before its following sound", async () => {
	writeFileSync(join(directory, "shortcodes/sfx.json"), readFileSync("data/shortcodes/sfx.json"))
	soundPlayback.play.mockClear()
	soundPlayback.wait.mockReset()
	let releaseFirst!: () => void, releaseLoop!: () => void
	const first = new Promise<void>((resolve) => {
		releaseFirst = resolve
	})
	const loop = new Promise<void>((resolve) => {
		releaseLoop = resolve
	})
	soundPlayback.play.mockImplementation(async (sequence: string) => {
		if (sequence === "first-sound") await first
		return sequence === "breathing-loop"
			? { looping: true, name: sequence, durationSeconds: 8 }
			: { durationSeconds: 1, steps: [] }
	})
	soundPlayback.wait
		.mockResolvedValueOnce(undefined)
		.mockResolvedValueOnce(undefined)
		.mockImplementationOnce(() => loop)
	const { id: sessionId } = (await (
		await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({ name: "Ordered inline sounds" }),
		})
	).json()) as { id: string }
	modelOutput = '<sfx>first-sound</sfx> Between. <sfx duration="8s">breathing-loop</sfx> Then <sfx>last-sound</sfx>'
	try {
		const response = await api("/api/chat", {
			method: "POST",
			body: JSON.stringify({
				sessionId,
				messages: [{ role: "user", content: "Perform three sounds." }],
			}),
		})
		const completion = response.text()
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { getToolJobExecutor } = await import("$lib/server/tools/jobs/service")
		const jobs = () =>
			runWithUserContext("user-1", () =>
				getToolJobExecutor()
					.store.sessionJobs(sessionId)
					.filter((job) => job.name === "play_sfx"),
			)
		await waitFor(() => Promise.resolve(jobs().length === 3))
		await waitFor(() => Promise.resolve(soundPlayback.play.mock.calls.length === 1))
		expect(soundPlayback.play.mock.calls.map((call) => call[0] as string)).toEqual(["first-sound"])
		releaseFirst()
		await waitFor(() => Promise.resolve(soundPlayback.wait.mock.calls.length === 3))
		expect(soundPlayback.play.mock.calls.map((call) => call[0] as string)).toEqual([
			"first-sound",
			"breathing-loop",
		])
		expect(soundPlayback.play.mock.calls[1][2]).toMatchObject({
			duration: "8s",
			messageId: expect.any(Number) as unknown,
		})
		const messageIds = soundPlayback.wait.mock.calls.map((call) => call[0] as number)
		expect(messageIds[0]).toEqual(expect.any(Number))
		expect(new Set(messageIds).size).toBe(1)
		releaseLoop()
		expect(await completion).not.toContain('"type":"error"')
		await waitFor(() => Promise.resolve(jobs().every((job) => job.status === "succeeded")))
		expect(soundPlayback.play.mock.calls.map((call) => call[0] as string)).toEqual([
			"first-sound",
			"breathing-loop",
			"last-sound",
		])
	} finally {
		releaseFirst()
		releaseLoop()
		soundPlayback.wait.mockReset().mockResolvedValue(undefined)
		soundPlayback.play.mockResolvedValue({ durationSeconds: 0.5, steps: [] })
	}
})

it("renders all inline actions and tool receipts inside one shared Markdown flow", async () => {
	const names = [
		"sfx",
		"presence",
		"remember",
		"image",
		"edit_image",
		"video",
		"inner-thought",
		"rest",
		"bring-forward",
		"terminate-session",
		"custom-action",
	]
	const parts: MessageContent["parts"] = []
	for (const [index, name] of names.entries()) {
		const id = `display-action-${index}`
		const backend = name === "sfx" ? "play_sfx" : "backend"
		parts.push(
			{ type: "text", text: `Before ${name} ` },
			{
				type: "tool_call",
				id,
				name: backend,
				args: { sequence: "replay-laugh" },
				shortcode: { name, raw: `<${name}>example</${name}>`, revision: "display", notes: [] },
			},
			{
				type: "tool_result",
				id,
				name: backend,
				result: "Done",
				shortcode: { name, callId: id, status: "completed" },
			},
			{ type: "text", text: " after. " },
		)
	}
	parts.push(
		{ type: "tool_call", id: "native-display", name: "search", args: {} },
		{ type: "tool_result", id: "native-display", name: "search", result: "Example search result" },
		{ type: "text", text: " Finished." },
	)
	const { id: sessionId } = (await (
		await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({ name: "Shared Markdown flow" }),
		})
	).json()) as { id: string }
	expect(
		(
			await api(`/api/sessions/${sessionId}/messages`, {
				method: "POST",
				body: JSON.stringify({
					role: "assistant",
					content: { version: 2, parts },
				}),
			})
		).ok,
	).toBe(true)
	const before = soundPlayback.play.mock.calls.length
	const page = await context.newPage()
	try {
		await page.goto(`/app/chat?session=${encodeURIComponent(sessionId)}`)
		const prose = page.locator(".chat-message.assistant .chat-message-content.markdown-content")
		await prose.locator(".structured-tool-details").last().waitFor()
		expect(await prose.textContent()).toContain("Finished.")
		expect(await prose.locator(":scope > p").count()).toBe(1)
		expect(await prose.locator(".markdown-segments, .text").count()).toBe(0)
		expect(await prose.count()).toBe(1)
		expect(await prose.locator(".markdown-content").count()).toBe(0)
		expect(await prose.locator(".shortcode-details").count()).toBe(names.length - 1)
		expect(await prose.locator(".structured-tool-details").count()).toBe(2)
		async function checkFlow() {
			const rows = await prose.locator(".tool-details, .sfx-play-button").evaluateAll((elements) =>
				elements.map((element) => {
					const style = getComputedStyle(element)
					const visible = element
					const textStyle = getComputedStyle(visible)
					const parent = element.closest(".markdown-content")!
					return {
						display: style.display,
						lineHeights: [...element.getClientRects()].map((rect) => rect.height),
						lineHeight: parseFloat(style.lineHeight),
						fontSize: textStyle.fontSize,
						proseFontSize: getComputedStyle(parent).fontSize,
						padding: textStyle.padding,
						background: style.backgroundColor,
						border: style.borderWidth,
					}
				}),
			)
			expect(rows).toHaveLength(names.length + 2)
			for (const row of rows) {
				expect(row.display).toBe("inline")
				for (const height of row.lineHeights) expect(height).toBeLessThanOrEqual(row.lineHeight + 1)
				expect(row.fontSize).toBe(row.proseFontSize)
				expect(row.padding).toBe("0px")
				expect(row.background).toBe("rgba(0, 0, 0, 0)")
				expect(row.border).toBe("0px")
			}
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
		}
		// A receipt must not force the following prose onto another line.
		const sharedLine = await prose
			.locator(".shortcode-details")
			.first()
			.evaluate((element) => {
				const range = document.createRange()
				range.selectNodeContents(element.nextSibling!)
				const next = range.getClientRects()[0]
				const control = element.getBoundingClientRect()
				return Math.abs(next.top + next.height / 2 - control.top - control.height / 2)
			})
		expect(sharedLine).toBeLessThan(4)

		await checkFlow()
		await page.screenshot({ path: "/tmp/clara-all-inline-desktop.png", fullPage: true })
		const receipt = prose.locator(".shortcode-details").first()
		await receipt.click()
		const details = page.locator(".tool-receipt-panel")
		await details.waitFor()
		expect(await details.locator("pre").textContent()).toContain("backend")
		expect(await prose.locator(":scope > p").count()).toBe(1)
		await page.keyboard.press("Escape")
		await details.waitFor({ state: "hidden" })
		await page.setViewportSize({ width: 390, height: 844 })
		await checkFlow()
		await page.screenshot({ path: "/tmp/clara-all-inline-mobile.png", fullPage: true })
		expect(soundPlayback.play.mock.calls.length).toBe(before)
	} finally {
		await page.close()
	}
})

it("schedules an inline follow-up without an immediate continuation and runs it server-side in the same chat", async () => {
	writeFileSync(join(directory, "shortcodes/follow-up.json"), readFileSync("data/shortcodes/follow-up.json"))
	const { id: sessionId } = (await (
		await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({ name: "Follow-up integration fixture" }),
		})
	).json()) as { id: string }
	await api(`/api/sessions/${sessionId}/messages`, {
		method: "POST",
		body: JSON.stringify({ role: "user", content: "Leave a little space, then continue." }),
	})
	const before = requests.length
	modelOutput = 'Take your time. <follow-up seconds="0.02"/>'
	const response = await api("/api/chat", { method: "POST", body: JSON.stringify({ sessionId, messages: [] }) })
	expect(response.ok).toBe(true)
	const result = await response.text()
	expect(result).not.toContain('"type":"error"')
	expect(requests.length, result).toBe(before + 1)
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { chatStore } = await import("$lib/server/chat/file-store")
	const { readFollowUp } = await import("$lib/server/chat/follow-up-store")
	const { runFollowUpTick } = await import("$lib/server/chat/follow-ups")
	const getChoice = () => runWithUserContext("user-1", () => readFollowUp(chatStore().directory, sessionId))
	expect(getChoice()).toMatchObject({ status: "pending", dueAt: null, requests: [{ seconds: 0.02 }] })
	expect(result).toContain("Follow-up scheduled: 0.02s")
	modelOutput = "<think>A thought after giving space.</think>Something else occurred to me."
	await waitFor(async () => {
		runWithUserContext("user-1", runFollowUpTick)
		const rows = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
			role: string
			content: MessageContent
		}[]
		return rows.some((row) => contentText(row.content).includes("Something else occurred to me."))
	})
	runWithUserContext("user-1", runFollowUpTick)
	expect(requests.length).toBe(before + 2)
	expect(requests.at(-1)?.messages.at(-1)).toMatchObject({
		role: "system",
		name: "clara_control",
		content: expect.stringContaining("You scheduled this follow-up yourself.") as unknown,
	})
	expect(requests.at(-1)?.messages[0].content).not.toContain("You scheduled this follow-up yourself.")
	const rows = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
		role: string
		content: MessageContent
	}[]
	expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "assistant"])
	expect(getChoice()?.status).toBe("finished")
})

it("manages recipe revisions through ordinary chat tools and uses the restored action in the browser", async () => {
	const { id: sessionId } = (await (
		await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "recipe-management" }) })
	).json()) as { id: string }
	const path = join(directory, "shortcodes/managed-browser.json")
	const recipe = {
		description: "Browser-managed action",
		has_content: false,
		show_content: false,
		tool_call: "set_status",
		tool_call_args: { text: "Managed browser action" },
	}
	const page = await context.newPage()
	const revision = () => createHash("sha256").update(readFileSync(path)).digest("hex")
	const manage = async (action: string, extra: Record<string, unknown> = {}) => {
		nativeCall = {
			name: "shortcode_recipes",
			arguments: JSON.stringify({ action, name: "managed-browser", ...extra }),
		}
		modelOutput = ""
		continuationOutput = `Management ${action} complete.`
		const response = await api("/api/chat", {
			method: "POST",
			body: JSON.stringify({ sessionId, messages: [{ role: "user", content: `Manage the recipe: ${action}.` }] }),
		})
		expect(response.ok).toBe(true)
		const stream = await response.text()
		expect(stream).not.toContain('"type":"error"')
		await page.goto(`/app/chat?session=${encodeURIComponent(sessionId)}`)
		await page.getByText(`Management ${action} complete.`, { exact: true }).last().waitFor()
		return stream
	}
	try {
		await manage("save", { recipe, expected_revision: "missing" })
		const original = readFileSync(path, "utf8"),
			first = revision()
		expect(await manage("read")).toContain(first)
		await manage("save", { recipe: { ...recipe, description: "Edited in chat" }, expected_revision: first })
		const edited = readFileSync(path, "utf8"),
			second = revision()
		expect(await manage("save", { recipe, expected_revision: first })).toContain(
			"Recipe changed; read it again before editing",
		)
		expect(readFileSync(path, "utf8")).toBe(edited)
		await manage("disable", { expected_revision: second })
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ enabled: false })
		await manage("enable", { expected_revision: revision() })
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ enabled: true })
		await manage("delete", { expected_revision: revision() })
		expect(() => readFileSync(path)).toThrow()
		expect(await manage("history")).toContain(first)
		await manage("restore", { revision: first, expected_revision: "missing" })
		expect(readFileSync(path, "utf8")).toBe(original)
		modelOutput = "<managed-browser/>Browser management works."
		const response = await api("/api/chat", {
			method: "POST",
			body: JSON.stringify({ sessionId, messages: [{ role: "user", content: "Use the restored action." }] }),
		})
		expect(await response.text()).not.toContain('"type":"error"')
		const rows = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
			role: string
			content: MessageContent
		}[]
		expect(contentText(rows.filter((row) => row.role === "assistant").at(-1)!.content)).toBe(
			"Browser management works.",
		)
		await page.reload()
		await page.getByText("Browser management works.", { exact: false }).waitFor()
		await page.getByText("<managed-browser> ✓", { exact: true }).waitFor()
		await waitFor(async () =>
			JSON.stringify(await (await api("/api/status")).json()).includes("Managed browser action"),
		)
	} finally {
		await page.close()
	}
})
