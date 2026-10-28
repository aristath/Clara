import { startTestEmbeddings } from "../../../test-embeddings"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { ServerType } from "@hono/node-server"

/**
 * API-level e2e for the steer endpoint against a REAL server run with a pausable LLM:
 * turn 1 blocks at a gate (a "long generation"), a steer POSTed during that window must
 * (a) persist immediately, (b) be delivered at the step boundary as a steer event, and
 * (c) shape the next LLM call. The final 404 guards the race fallback the client uses
 * when a steer loses to a finishing run.
 */

let embeddings: Awaited<ReturnType<typeof startTestEmbeddings>>
let claraDir: string
let server: ServerType
let baseURL = ""
let cookie = ""
let releaseTurn1: (() => void) | null = null
let releaseTurn2: (() => void) | null = null
let llmCalls = 0

async function api(path: string, init?: RequestInit): Promise<Response> {
	return fetch(`${baseURL}${path}`, {
		...init,
		headers: { "content-type": "application/json", cookie, ...(init?.headers ?? {}) },
	})
}

async function jsonBody<T>(response: Response): Promise<T> {
	return (await response.json()) as T
}

function parseStreamLine(line: string): { type: string; [key: string]: unknown } | null {
	try {
		const parsed = JSON.parse(line) as { type?: unknown }
		return parsed && typeof parsed.type === "string" ? (parsed as { type: string; [key: string]: unknown }) : null
	} catch {
		return null
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 20))
	}
	throw new Error("waitFor timed out")
}

beforeAll(async () => {
	embeddings = await startTestEmbeddings()
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-steer-"))
	mkdirSync(join(claraDir, "tasks"), { recursive: true })

	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		PLAYBOOKS_DIR: join(claraDir, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/playbooks/queue-worker", () => ({
		ensurePlaybookQueueStarted: vi.fn(() => Promise.resolve()),
		wakePlaybookQueue: vi.fn(() => Promise.resolve()),
	}))
	// Pausable LLM: turn 1 waits at the gate then replies; turn 3 (root-deletion test)
	// waits at a second gate and replies with NOTHING, so the pre-split row is empty
	// and gets deleted; the turns after each steer reply at once.
	vi.doMock("$lib/server/llm/loop-protected-chat", () => ({
		streamLoopProtectedChatCompletion: () => {
			llmCalls += 1
			const turn = llmCalls
			return {
				async *[Symbol.asyncIterator]() {
					if (turn === 1) {
						await new Promise<void>((resolve) => {
							releaseTurn1 = resolve
						})
						yield { choices: [{ index: 0, delta: { content: "starting work" } }] }
					} else if (turn === 3) {
						await new Promise<void>((resolve) => {
							releaseTurn2 = resolve
						})
						// No chunks: an empty turn, so the root row is deleted on the split.
					} else {
						yield {
							choices: [
								{
									index: 0,
									delta: { content: turn === 2 ? "steered reply" : "steered reply 2" },
								},
							],
						}
					}
				},
			}
		},
		createLoopProtectedChatCompletion: () => ({}),
	}))

	const { createApp } = await import("../../../app")
	const app = createApp()
	const { serve } = await import("@hono/node-server")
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

	const prefs = await api("/api/settings/device", {
		method: "POST",
		body: JSON.stringify({
			contextSize: 262144,
			defaultModel: "e2e-model",
			llmBaseUrl: embeddings.baseUrl,
			memoryStore: embeddings.memoryStore,
			llmApiKey: "e2e-key",
			mcpServers: [],
		}),
	})
	expect(prefs.ok).toBe(true)
	const userPrefs = await api("/api/settings/user-preferences", {
		method: "POST",
		body: JSON.stringify({ workspace: claraDir }),
	})
	expect(userPrefs.ok).toBe(true)
}, 120_000)

afterAll(async () => {
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	await embeddings?.close()
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/playbooks/queue-worker")
	vi.doUnmock("$lib/server/llm/loop-protected-chat")
})

describe("chat steer (api e2e)", () => {
	it("persists a steer mid-run, delivers it at the step boundary, and splits the assistant message", async () => {
		const session = await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({ name: "steer-e2e" }),
		})
		expect(session.status).toBe(201)
		const sessionId = (await jsonBody<{ id: string }>(session)).id

		const started = await api("/api/chat", {
			method: "POST",
			headers: { "x-clara-chat-stream": "structured" },
			body: JSON.stringify({
				sessionId,
				messages: [{ role: "user", content: { version: 1, parts: [{ type: "text", text: "do the thing" }] } }],
			}),
		})
		expect(started.ok).toBe(true)
		const originalAssistantId = Number(started.headers.get("X-Assistant-Message-Id"))
		const originalHeader = started.headers.get("X-Chat-Original-Assistant-Message-Id")
		expect(originalHeader).toBe(String(originalAssistantId))
		expect(started.headers.get("content-type") ?? "").toContain("application/x-ndjson")

		// Wait until turn 1 is actually parked at the gate, so the steer lands mid-run.
		await waitFor(() => llmCalls === 1)

		const steer = await api("/api/chat/steer", {
			method: "POST",
			body: JSON.stringify({
				sessionId,
				content: { version: 1, parts: [{ type: "text", text: "no, check the other folder" }] },
			}),
		})
		expect(steer.status).toBe(202)
		const steerMessageId = (await jsonBody<{ messageId: number }>(steer)).messageId
		expect(steerMessageId).toBeGreaterThan(0)

		// The steer is persisted immediately — refresh-safe before it is even delivered.
		const earlyMessages = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
			role: string
			content: unknown
		}[]
		expect(
			earlyMessages.some(
				(message) =>
					message.role === "user" && JSON.stringify(message.content).includes("no, check the other folder"),
			),
		).toBe(true)

		releaseTurn1?.()

		const body = await started.text()
		const events = body
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.map(parseStreamLine)
			.filter((event): event is { type: string; [key: string]: unknown } => event !== null)

		const steerEvent = events.find((event) => event.type === "steer")
		expect(steerEvent).toBeTruthy()
		expect(steerEvent?.deliveredIds).toEqual([steerMessageId])
		const newAssistantId = steerEvent?.assistantMessageId as number
		expect(newAssistantId).not.toBe(originalAssistantId)

		const text = events
			.filter((event) => event.type === "text")
			.map((event) => event.text)
			.join("")
		expect(text).toContain("starting work")
		expect(text).toContain("steered reply")
		// The steer event sits between the two turns' text.
		const steerIndex = events.findIndex((event) => event.type === "steer")
		const firstTextIndex = events.findIndex((event) => event.type === "text")
		const lastTextIndex = events.length - 1 - [...events].reverse().findIndex((event) => event.type === "text")
		expect(steerIndex).toBeGreaterThan(firstTextIndex)
		expect(steerIndex).toBeLessThan(lastTextIndex)

		// The next LLM turn actually saw the steer content.
		expect(llmCalls).toBe(2)

		// Persistence: pre-steer text on the root row, post-steer text on the fresh row.
		const messages = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
			id: number
			role: string
			content: unknown
		}[]
		const root = messages.find((message) => message.id === originalAssistantId)
		const fresh = messages.find((message) => message.id === newAssistantId)
		expect(JSON.stringify(root?.content ?? "")).toContain("starting work")
		expect(JSON.stringify(root?.content ?? "")).not.toContain("steered reply")
		expect(JSON.stringify(fresh?.content ?? "")).toContain("steered reply")
		expect(
			messages.some(
				(message) =>
					message.role === "user" && JSON.stringify(message.content).includes("no, check the other folder"),
			),
		).toBe(true)

		// The run is finished: further steers 404 (the client falls back to a normal send).
		const lateSteer = await api("/api/chat/steer", {
			method: "POST",
			body: JSON.stringify({
				sessionId,
				content: { version: 1, parts: [{ type: "text", text: "too late" }] },
			}),
		})
		expect(lateSteer.status).toBe(404)
	}, 60_000)

	it("deletes the pre-split assistant row when the split found no content in it", async () => {
		const session = await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({ name: "steer-e2e-empty-split" }),
		})
		expect(session.status).toBe(201)
		const sessionId = (await jsonBody<{ id: string }>(session)).id

		const started = await api("/api/chat", {
			method: "POST",
			headers: { "x-clara-chat-stream": "structured" },
			body: JSON.stringify({
				sessionId,
				messages: [
					{ role: "user", content: { version: 1, parts: [{ type: "text", text: "do the other thing" }] } },
				],
			}),
		})
		expect(started.ok).toBe(true)
		const originalAssistantId = Number(started.headers.get("X-Assistant-Message-Id"))

		// Turn 3 is parked at the second gate and yields NO content: the split will find
		// an empty pre-split row and must delete it instead of keeping a blank bubble.
		await waitFor(() => llmCalls === 3)

		const steer = await api("/api/chat/steer", {
			method: "POST",
			body: JSON.stringify({
				sessionId,
				content: { version: 1, parts: [{ type: "text", text: "make it blue" }] },
			}),
		})
		expect(steer.status).toBe(202)
		const steerMessageId = (await jsonBody<{ messageId: number }>(steer)).messageId

		releaseTurn2?.()

		const body = await started.text()
		const events = body
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.map(parseStreamLine)
			.filter((event): event is { type: string; [key: string]: unknown } => event !== null)

		const steerEvent = events.find((event) => event.type === "steer")
		expect(steerEvent).toBeTruthy()
		expect(steerEvent?.deliveredIds).toEqual([steerMessageId])
		const newAssistantId = steerEvent?.assistantMessageId as number
		expect(newAssistantId).not.toBe(originalAssistantId)

		expect(llmCalls).toBe(4)
		const messages = (await (await api(`/api/sessions/${sessionId}/messages`)).json()) as {
			id: number
			role: string
			content: unknown
		}[]
		// The empty root row is gone; the transcript is [user, steer, assistant].
		expect(messages.some((message) => message.id === originalAssistantId)).toBe(false)
		const fresh = messages.find((message) => message.id === newAssistantId)
		expect(JSON.stringify(fresh?.content ?? "")).toContain("steered reply 2")
		// The transcript is exactly [steer user row, fresh assistant row] — the steer
		// sorts before the continuation (the original user row is not persisted here
		// because the test posts /api/chat directly, skipping the client's appendMessage).
		expect(messages.map((message) => message.id)).toEqual([steerMessageId, newAssistantId])
	}, 60_000)

	it("rejects empty steer content", async () => {
		const session = await api("/api/sessions", {
			method: "POST",
			body: JSON.stringify({ name: "steer-empty" }),
		})
		expect(session.status).toBe(201)
		const sessionId = (await jsonBody<{ id: string }>(session)).id

		const response = await api("/api/chat/steer", {
			method: "POST",
			body: JSON.stringify({
				sessionId,
				content: { version: 1, parts: [{ type: "text", text: "   " }] },
			}),
		})
		expect(response.status).toBe(400)
	})
})
