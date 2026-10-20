import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { ServerType } from "@hono/node-server"
import type OpenAI from "openai"
import type { MessageContent } from "@clara/shared"

let directory: string
let server: ServerType
let baseURL: string
let cookie = ""
const modelRequests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
let retrievalPath: string | null = null
let retrievalStep = 0
beforeEach(() => {
	modelRequests.length = 0
	retrievalPath = null
	retrievalStep = 0
})

async function api(path: string, init?: RequestInit) {
	return fetch(`${baseURL}${path}`, {
		...init,
		headers: { cookie, "content-type": "application/json", ...init?.headers },
	})
}
const content = (text: string): MessageContent => ({ version: 2, parts: [{ type: "text", text }] })

beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "clara-context-e2e-"))
	mkdirSync(join(directory, "tasks"), { recursive: true })
	vi.resetModules()
	vi.doMock("$lib/server/memory/context", () => ({
		recallPendingMemories: () => Promise.resolve(),
		loadRecollections: () => Promise.resolve(new Map()),
	}))
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: directory + "/playbooks",
	}))
	vi.doMock("$lib/server/llm/loop-protected-chat", () => ({
		streamLoopProtectedChatCompletion: (
			_client: unknown,
			params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
		) => {
			modelRequests.push(structuredClone(params))
			return (async function* () {
				// Match the deployed Qwen template's single leading system-message contract.
				if (params.messages.some((message, index) => message.role === "system" && index !== 0))
					throw new Error("400 System message must be at the beginning.")
				await Promise.resolve()
				if (retrievalPath) {
					if (retrievalStep < 2) {
						const name = retrievalStep++ === 0 ? "chat_search_files" : "chat_read_file"
						const args =
							name === "chat_search_files"
								? { path: retrievalPath, query: "frame 1" }
								: { path: retrievalPath, max_chars: 16000 }
						yield {
							choices: [
								{
									index: 0,
									delta: {
										tool_calls: [
											{
												index: 0,
												id: `history-${retrievalStep}`,
												type: "function",
												function: { name, arguments: JSON.stringify(args) },
											},
										],
									},
								},
							],
						}
						return
					}
					const retrieved = params.messages.filter((message) => message.role === "tool")
					expect(JSON.stringify(retrieved)).toContain("Clara appears in frame 1")
					expect(JSON.stringify(retrieved)).toContain("avatar enters later")
					yield {
						choices: [
							{ index: 0, delta: { content: "Frame 1 features Clara; your avatar enters later." } },
						],
					}
					return
				}
				yield { choices: [{ index: 0, delta: { content: "Reply after recovery" } }] }
			})()
		},
		createLoopProtectedChatCompletion: () =>
			Promise.resolve({ choices: [{ message: { content: "Semantic summary of the earlier conversation." } }] }),
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	const login = await api("/api/auth/login", { method: "POST", body: JSON.stringify({ userId: "user-1", pin: "0000" }) })
	expect(login.ok).toBe(true)
	cookie = login.headers.get("set-cookie")?.split(";")[0] ?? ""
	expect(
		(
			await api("/api/settings/device", {
				method: "POST",
				body: JSON.stringify({
					defaultModel: "e2e-model",
					llmBaseUrl: "http://localhost:9",
					llmApiKey: "e2e",
					mcpServers: [],
				}),
			})
		).ok,
	).toBe(true)
	expect(
		(
			await api("/api/settings/user-preferences", {
				method: "POST",
				body: JSON.stringify({
					contextSize: 250_000,
					workspace: directory,
					contextCompaction: { enabled: true },
				}),
			})
		).ok,
	).toBe(true)
}, 120_000)

afterAll(async () => {
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (directory) rmSync(directory, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/llm/loop-protected-chat")
	vi.doUnmock("$lib/server/memory/context")
})

async function session(messages: { role: string; content: MessageContent }[]) {
	const response = await api("/api/sessions", { method: "POST", body: JSON.stringify({ name: "Context recovery" }) })
	const { id } = (await response.json()) as { id: string }
	expect((await api(`/api/sessions/${id}/messages`, { method: "PUT", body: JSON.stringify({ messages }) })).ok).toBe(
		true,
	)
	return id
}

async function send(sessionId: string, text: string) {
	expect(
		(
			await api(`/api/sessions/${sessionId}/messages`, {
				method: "POST",
				body: JSON.stringify({ role: "user", content: content(text) }),
			})
		).ok,
	).toBe(true)
	const response = await api("/api/chat", {
		method: "POST",
		headers: { "x-clara-chat-stream": "structured" },
		body: JSON.stringify({ sessionId, messages: [{ role: "user", content: content(text) }] }),
	})
	expect(response.ok).toBe(true)
	return (await response.text())
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { type: string; text?: string; error?: string })
}

describe("functional chat with a rolling context window", () => {
	it("retrieves earlier comic decisions from the actual archive after they leave context", async () => {
		const id = await session([
			{
				role: "user",
				content: content("Comic story decision: Clara appears in frame 1. My avatar enters later."),
			},
			{ role: "assistant", content: content("Long intervening discussion. ".repeat(20000)) },
		])
		const start = modelRequests.length
		retrievalPath = `${id}.md`
		retrievalStep = 0
		try {
			const events = await send(id, "Continue the comic using our earlier character decisions.")
			expect(events.filter((event) => event.type === "error")).toEqual([])
			expect(JSON.stringify(modelRequests[start].messages)).not.toContain("Clara appears in frame 1")
			expect(JSON.stringify(modelRequests[start].messages[0])).toContain("older context entries were omitted")
			expect(events).toContainEqual(
				expect.objectContaining({ type: "text", text: "Frame 1 features Clara; your avatar enters later." }),
			)
			expect(retrievalStep).toBe(2)
		} finally {
			retrievalPath = null
		}
	})
	it("answers new messages with bounded context while preserving the full Markdown history", async () => {
		const oldReply = "x".repeat(400_000)
		const id = await session([
			{ role: "user", content: content("Old request") },
			{ role: "assistant", content: content(oldReply) },
		])
		const first = await send(id, "Continue now")
		expect(first.some((event) => event.type === "notice")).toBe(false)
		expect(first.filter((event) => event.type === "error")).toEqual([])
		expect(first.some((event) => event.type === "text" && event.text === "Reply after recovery")).toBe(true)
		const second = await send(id, "And continue again")
		expect(second.some((event) => event.type === "error")).toBe(false)
		expect(modelRequests).toHaveLength(2)
		expect(JSON.stringify(modelRequests[0].messages)).toContain("Continue now")
		expect(JSON.stringify(modelRequests[1].messages)).toContain("And continue again")
		for (const request of modelRequests) {
			expect(request.messages[0].content).toContain('Tool discovery entry points: ["tool_search"]')
			expect(request.messages[0].content).not.toContain('"media_get"')
		}
		expect(JSON.stringify(modelRequests[0].messages)).not.toContain(oldReply)
		const rows = (await (await api(`/api/sessions/${id}/messages`)).json()) as { content: MessageContent }[]
		expect(
			rows.some((row) => row.content.parts.some((part) => part.type === "text" && part.text === oldReply)),
		).toBe(true)
		expect(readFileSync(join(directory, "users", "user-1", "chats", `${id}.md`), "utf8")).toContain(oldReply)
	})

	it("does not emit summaries or modify the archive when older exchanges leave context", async () => {
		const messages = Array.from({ length: 5 }, (_, index) => [
			{ role: "user", content: content(`Earlier question ${index}`) },
			{ role: "assistant", content: content("Earlier fact. ".repeat(8000)) },
		]).flat()
		const id = await session(messages)
		const events = await send(id, "Latest request")
		expect(events.some((event) => event.type === "context_snapshot_committed")).toBe(false)
		expect(events.filter((event) => event.type === "notice" || event.type === "error")).toEqual([])
		expect(JSON.stringify(modelRequests.at(-1)?.messages)).toContain("Latest request")
		const archive = readFileSync(join(directory, "users", "user-1", "chats", `${id}.md`), "utf8")
		expect(archive).toContain("Earlier question 0")
		expect(archive).not.toContain("CONTEXT-SUMMARY")
	})
})
