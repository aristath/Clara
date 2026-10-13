import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { ServerType } from "@hono/node-server"
import type OpenAI from "openai"
import type { MessageContent } from "@clara/shared"

let directory: string
let server: ServerType
let baseURL: string
let cookie = ""
let failSummary = true
let compactionAttempts = 0
const modelRequests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []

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
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: directory + "/playbooks",
	}))
	vi.doMock("$lib/server/chat/compaction", async () => {
		const actual =
			await vi.importActual<typeof import("$lib/server/chat/compaction")>("$lib/server/chat/compaction")
		return {
			...actual,
			compactStoredConversation: (...args: Parameters<typeof actual.compactStoredConversation>) => {
				compactionAttempts++
				if (failSummary) return Promise.reject(new Error("Simulated compaction outage"))
				return actual.compactStoredConversation(...args)
			},
		}
	})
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
				yield { choices: [{ index: 0, delta: { content: "Reply after recovery" } }] }
			})()
		},
		createLoopProtectedChatCompletion: () =>
			Promise.resolve({ choices: [{ message: { content: "Semantic summary of the earlier conversation." } }] }),
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("@hono/node-server")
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
	vi.doUnmock("$lib/server/chat/compaction")
	vi.doUnmock("$lib/server/llm/loop-protected-chat")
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

describe("functional chat after compaction failure", () => {
	it("answers two new messages despite a compaction outage and preserves the full old history", async () => {
		const oldReply = "x".repeat(400_000)
		const id = await session([
			{ role: "user", content: content("Old request") },
			{ role: "assistant", content: content(oldReply) },
		])
		const first = await send(id, "Continue now")
		expect(first.some((event) => event.type === "notice")).toBe(true)
		expect(first.filter((event) => event.type === "error")).toEqual([])
		expect(first.some((event) => event.type === "text" && event.text === "Reply after recovery")).toBe(true)
		const second = await send(id, "And continue again")
		expect(second.some((event) => event.type === "error")).toBe(false)
		expect(compactionAttempts).toBe(1)
		expect(modelRequests).toHaveLength(2)
		expect(JSON.stringify(modelRequests[0].messages)).toContain("Continue now")
		expect(JSON.stringify(modelRequests[1].messages)).toContain("And continue again")
		for (const request of modelRequests) expect(request.messages[0].content).toContain('"media_get"')
		expect(JSON.stringify(modelRequests[0].messages)).not.toContain(oldReply)
		const rows = (await (await api(`/api/sessions/${id}/messages`)).json()) as { content: MessageContent }[]
		expect(
			rows.some((row) => row.content.parts.some((part) => part.type === "text" && part.text === oldReply)),
		).toBe(true)
		expect(readFileSync(join(directory, "users", "user-1", "context-recovery.jsonl"), "utf8")).toContain(
			"Simulated compaction outage",
		)
	})

	it("uses semantic compaction as the normal path and emits no emergency notice when it succeeds", async () => {
		failSummary = false
		const messages = Array.from({ length: 5 }, (_, index) => [
			{ role: "user", content: content(`Earlier question ${index}`) },
			{ role: "assistant", content: content("Earlier fact. ".repeat(8_000)) },
		]).flat()
		const id = await session(messages)
		const events = await send(id, "Latest request")
		expect(events.some((event) => event.type === "context_snapshot_committed")).toBe(true)
		expect(events.filter((event) => event.type === "notice" || event.type === "error")).toEqual([])
		expect(JSON.stringify(modelRequests.at(-1)?.messages)).toContain("Semantic summary")
		expect(JSON.stringify(modelRequests.at(-1)?.messages)).toContain("Latest request")
		expect(modelRequests.at(-1)?.messages[0].content).toContain('"media_get"')
	})
})
