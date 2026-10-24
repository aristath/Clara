import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ServerType } from "@hono/node-server"
import { resolveChatCompaction } from "@clara/shared"
import type OpenAI from "openai"

// Opt-in real inference, isolated Core state. No production chats or memories are touched.
describe.skipIf(!process.env.CLARA_LIVE_MODEL_URL)("Clara memory with her configured model", () => {
	let directory: string,
		baseURL: string,
		cookie = "",
		server: ServerType
	const report: {
		model: string
		turns: { name: string; milliseconds: number; calls: string[]; errors: string[] }[]
		modelOutputs: { content: string; retries: number }[]
	} = { model: process.env.CLARA_LIVE_MODEL ?? "default", turns: [], modelOutputs: [] }
	const content = (text: string) => ({ version: 2, parts: [{ type: "text", text }] })
	const api = (path: string, init?: RequestInit) =>
		fetch(baseURL + path, { ...init, headers: { cookie, "content-type": "application/json", ...init?.headers } })
	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), "clara-live-simplification-"))
		mkdirSync(join(directory, "shortcodes"), { recursive: true })
		for (const name of ["remember", "presence"])
			writeFileSync(join(directory, `shortcodes/${name}.json`), readFileSync(`data/shortcodes/${name}.json`))
		vi.resetModules()
		vi.doMock("$lib/server/core/paths", () => ({
			CLARA_DIR: directory,
			SHARED_DIR: join(directory, "shared"),
			USERS_DIR: join(directory, "users"),
			CLARA_SCOPE_ID: "clara",
			GLOBAL_PLAYBOOK_USER_ID: "clara",
			SHARED_MEMORY_USER_ID: "clara",
			PLAYBOOKS_DIR: join(directory, "playbooks"),
		}))
		// Automatic recall is independently tested. This run exercises explicit model capture and verification.
		vi.doMock("$lib/server/memory/context", () => ({
			recallPendingMemories: () => Promise.resolve(),
			loadRecollections: () => Promise.resolve(new Map()),
		}))
		// Preserve real inference and capture emitted markup separately from its rendered projection.
		vi.doMock("$lib/server/llm/loop-protected-chat", async (original) => {
			const actual = await original<typeof import("$lib/server/llm/loop-protected-chat")>()
			return {
				...actual,
				streamLoopProtectedChatCompletion: async function* (
					...args: Parameters<typeof actual.streamLoopProtectedChatCompletion>
				): AsyncGenerator<OpenAI.Chat.ChatCompletionChunk> {
					const [client, params, options] = args
					const output = { content: "", retries: 0 }
					report.modelOutputs.push(output)
					for await (const chunk of actual.streamLoopProtectedChatCompletion(client, params, {
						...options,
						onLoopDetected: async (event) => {
							output.retries++
							await options?.onLoopDetected?.(event)
						},
					})) {
						output.content += chunk.choices[0]?.delta.content ?? ""
						yield chunk
					}
				},
			}
		})
		const { createApp } = await import("./app")
		const { serve } = await import("./test-server")
		const app = createApp()
		const port = await new Promise<number>((resolve) => {
			server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
		})
		baseURL = `http://127.0.0.1:${port}`
		const login = await api("/api/auth/login", {
			method: "POST",
			body: JSON.stringify({ userId: "user-1", pin: "0000" }),
		})
		expect(login.ok).toBe(true)
		cookie = login.headers.get("set-cookie")?.split(";")[0] ?? ""
		const tools = Object.fromEntries(
			[
				"memory_record",
				"memory_query",
				"memory_search",
				"memory_read",
				"memory_update",
				"memory_delete",
				"next_chat_message",
				"read_chat_messages",
				"search_previous_chats",
				"conversation_memory_read",
				"conversation_memory_write",
				"presence_read",
				"presence_write",
				"read_doc",
				"list_docs",
			].map((name) => [name, "allow"]),
		)
		const settings = await api("/api/settings/device", {
			method: "POST",
			body: JSON.stringify({
				llmBaseUrl: process.env.CLARA_LIVE_MODEL_URL,
				llmApiKey: process.env.CLARA_LIVE_MODEL_KEY ?? "local",
				defaultModel: report.model,
				contextSize: 250000,
				chatCompaction: resolveChatCompaction({ recentMessages: 12 }),
				defaultReasoningEffort: "medium",
				reasoningLevels: ["low", "medium", "xhigh"],
				mcpServers: [],
				memoryStore: { backend: "markdown" },
				toolPermissions: { profiles: { chat: { default: "deny", tools } } },
			}),
		})
		expect(settings.ok).toBe(true)
		const identity = (await (await api("/api/identity")).json()) as { versions: { user: number } }
		expect(
			(
				await api("/api/identity", {
					method: "PUT",
					body: JSON.stringify({
						user: "This is an isolated synthetic evaluation. The user is named Rowan.",
						expectedVersions: { user: identity.versions.user },
					}),
				})
			).ok,
		).toBe(true)
	}, 120000)
	afterAll(async () => {
		const { stopToolJobs } = await import("$lib/server/tools/jobs/service")
		await stopToolJobs()
		if (server) {
			if ("closeAllConnections" in server) server.closeAllConnections()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
		if (process.env.CLARA_LIVE_REPORT)
			writeFileSync(process.env.CLARA_LIVE_REPORT, JSON.stringify(report, null, 2) + "\n")
		if (directory) rmSync(directory, { recursive: true, force: true })
		vi.doUnmock("$lib/server/core/paths")
		vi.doUnmock("$lib/server/memory/context")
		vi.doUnmock("$lib/server/llm/loop-protected-chat")
	})
	async function session(name: string) {
		const response = await api("/api/sessions", { method: "POST", body: JSON.stringify({ name }) })
		expect(response.ok).toBe(true)
		return ((await response.json()) as { id: string }).id
	}
	async function send(id: string, text: string, name: string) {
		const started = Date.now()
		const saved = await api(`/api/sessions/${id}/messages`, {
			method: "POST",
			body: JSON.stringify({ role: "user", content: content(text) }),
		})
		expect(saved.ok).toBe(true)
		const { chatStore } = await import("$lib/server/chat/file-store")
		const before = chatStore("user-1").messages(id).at(-1)!.id
		const response = await api("/api/chat", {
			method: "POST",
			headers: { "x-clara-chat-stream": "structured" },
			body: JSON.stringify({ sessionId: id, messages: [] }),
		})
		expect(response.ok).toBe(true)
		const events = (await response.text())
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { type: string; error?: string })
		const parts = chatStore("user-1")
			.messages(id)
			.filter((message) => message.id > before)
			.flatMap((message) => message.content.parts)
		const errors = parts
			.filter((part) => part.type === "tool_result" && part.isError)
			.map((part) => (part.type === "tool_result" ? part.result : ""))
		const calls = parts
			.filter((part) => part.type === "tool_call")
			.map((part) => (part.type === "tool_call" ? (part.shortcode?.name ?? part.name) : ""))
		if (process.env.CLARA_LIVE_REPORT)
			writeFileSync(
				process.env.CLARA_LIVE_REPORT + `.${report.turns.length}.json`,
				JSON.stringify(parts, null, 2),
			)
		report.turns.push({ name, milliseconds: Date.now() - started, calls, errors })
		expect(events.filter((event) => event.type === "error")).toEqual([])
		// Tool mistakes may be repaired. Assertions below require actual saves and verified
		// read-back; the report preserves every failure rather than treating prose as proof.
		return parts
	}
	it("captures feelings, original spelling and uncertainty, reads back, and repairs a correction", async () => {
		const id = await session("Synthetic original testimony")
		const parts = await send(
			id,
			"For this test, call me Rowan. My childhood dog was called Πίκο; I call him Pico in English. He died around 2011, but I am not certain. I still miss him terribly. Please remember this, then read the saved memory back to check its content before moving on.",
			"capture and read-back",
		)
		expect(parts).toContainEqual(
			expect.objectContaining({
				type: "tool_call",
				shortcode: expect.objectContaining({ name: "remember" }) as unknown,
			}),
		)
		expect(parts).toContainEqual(expect.objectContaining({ type: "tool_call", name: "memory_read" }))
		const read = parts.findLast(
			(part) => part.type === "tool_result" && part.name === "memory_read" && !part.isError,
		)!
		expect(JSON.stringify(read)).toContain("Πίκο")
		expect(JSON.stringify(read)).toMatch(/miss|terribl/i)
		expect(JSON.stringify(read)).toMatch(/uncertain|not certain|around|approx/i)
		const corrected = await send(
			id,
			"A correction: his English spelling is Piko, not Pico. Please update the existing memory, preserve my original account and uncertainty, and read it back before moving on.",
			"correction and read-back",
		)
		expect(corrected).toContainEqual(expect.objectContaining({ type: "tool_call", name: "memory_update" }))
		const readback = corrected.findLast((part) => part.type === "tool_result" && part.name === "memory_read")!
		expect(JSON.stringify(readback)).toContain("Piko")
		expect(JSON.stringify(readback)).toContain("Πίκο")
	}, 600000)
	it("uses a bounded original-message reader and resumes after Proceed", async () => {
		const id = await session("Synthetic history traversal")
		const initial = [
			{
				role: "user",
				content: content("My favourite blue shirt feels like home. It belonged to my uncle Theo."),
			},
			{ role: "assistant", content: content("I understand.") },
			{
				role: "user",
				content: content(
					"I moved to a city called Luma around 2018, perhaps a year later. I felt very lonely at first.",
				),
			},
			...Array.from({ length: 13 }, () => ({
				role: "assistant",
				content: content("An intervening conversation turn."),
			})),
		]
		expect(
			(await api(`/api/sessions/${id}/messages`, { method: "PUT", body: JSON.stringify({ messages: initial }) }))
				.ok,
		).toBe(true)
		const { chatStore } = await import("$lib/server/chat/file-store")
		const { writeCompactRecord, compactSource, compactionFingerprint, COMPACT_VERSION } =
			await import("$lib/server/chat/compact-view")
		const { resolveChatCompaction } = await import("@clara/shared")
		const files = chatStore("user-1")
		for (const message of files.messages(id).filter((message) => message.role === "user"))
			writeCompactRecord(files.directory, id, {
				version: COMPACT_VERSION,
				source: compactSource(message),
				messageId: message.id,
				recipe: compactionFingerprint(resolveChatCompaction({ recentMessages: 12 })),
				createdAt: 1,
				methods: ["fixture"],
				segments: [
					{ type: "text", text: "Rowan shared a personal account with feelings and uncertain details." },
				],
			})
		const first = await send(
			id,
			"Read the original user messages one at a time. For now, process only the first: save any missing personal memories, read back what you saved, and keep a concise conversation note of your place and next step. Then stop. When I say Proceed, process the next original message the same way. Keep feelings, exact names and uncertainty.",
			"first original message",
		)
		expect(first).toContainEqual(expect.objectContaining({ type: "tool_call", name: "next_chat_message" }))
		expect(first).toContainEqual(expect.objectContaining({ type: "tool_call", name: "memory_read" }))
		const next = await send(id, "Proceed", "resume next original message")
		expect(next).toContainEqual(expect.objectContaining({ type: "tool_call", name: "next_chat_message" }))
		const readback = next.filter((part) => part.type === "tool_result" && part.name === "memory_read")
		expect(JSON.stringify(readback)).toContain("Luma")
		expect(JSON.stringify(readback)).toContain("lonely")
	}, 600000)
})
