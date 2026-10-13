import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import OpenAI from "openai"
import { afterEach, expect, it, vi } from "vitest"
import { createSessionsDb } from "../core/user-db"
import { loadActiveContextSnapshot } from "./context-store"
import { createPersistentChatRun, emitRunText, emitRunParts } from "./run-state"
import { executeChatRun } from "./execution"
import { createWorkingMemoryLoader, writeWorkingMemory } from "./working-memory"
import type { ChatExecutionContext } from "./context"
import type { AssistantTurnInput } from "./assistant-turn"
import type { ExecuteToolCallsInput } from "./tool-execution"

const state = vi.hoisted(() => ({
	root: "",
	handle: null as unknown as ReturnType<typeof createSessionsDb>,
	context: vi.fn<() => Promise<ChatExecutionContext>>(),
	turn: vi.fn(),
	tools: vi.fn(),
}))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return { ...actual, userDataDir: () => join(state.root, actual.currentUserId()) }
})
vi.mock("../core/user-db", async (original) => ({
	...(await original<typeof import("../core/user-db")>()),
	getSessionsHandle: () => state.handle,
	db: new Proxy(
		{},
		{
			get: (_, key) => {
				const value = state.handle.db[key as keyof typeof state.handle.db]
				return typeof value === "function" ? value.bind(state.handle.db) : value
			},
		},
	),
	stmts: new Proxy({}, { get: (_, key) => state.handle.stmts[key as keyof typeof state.handle.stmts] }),
}))
vi.mock("./context", () => ({ prepareChatExecutionContext: state.context }))
vi.mock("./assistant-turn", () => ({ streamAssistantTurn: state.turn }))
vi.mock("./tool-execution", () => ({ executeToolCalls: state.tools }))
vi.mock("../core/agent-busy", () => ({ beginAgentWork: () => vi.fn() }))
vi.mock("./search", () => ({ queueChatEmbeddingIndex: vi.fn() }))
vi.mock("./titles", () => ({ generateChatTitle: () => Promise.resolve(null) }))
vi.mock("./background-compaction", () => ({ queueBackgroundContextCompaction: () => Promise.resolve(null) }))
vi.mock("../observability/activity", () => ({ emitActivity: vi.fn() }))
vi.mock("./assets", () => ({
	getAssetDataUrl: (id: string) => Promise.resolve("data:image/png;base64," + Buffer.from(id).toString("base64")),
}))
let server: Server | undefined
let folder: string
const summaryRequests: { messages: { role: string; content: string }[] }[] = []
afterEach(async () => {
	if (server) {
		server.close()
		await once(server, "close")
		server = undefined
	}
	state.handle?.db.close()
	if (folder) rmSync(folder, { recursive: true, force: true })
})

it.each([false, true])(
	"continues a long single user turn through repeated compaction; summary failure=%s",
	async (fail) => {
		folder = mkdtempSync(join(tmpdir(), "clara-context-loop-"))
		state.root = folder
		const path = join(folder, "sessions.sqlite")
		state.handle = createSessionsDb(path)
		state.handle.stmts.insertSession.run("chat", "Chat", 1, 1, null)
		const userId = Number(
			state.handle.stmts.insertMessage.run("chat", "user", "Catalog all ten images one by one", 1)
				.lastInsertRowid,
		)
		summaryRequests.length = 0
		server = createServer((req, res) => {
			void (async () => {
				let body = ""
				for await (const part of req) body += String(part)
				const request = JSON.parse(body) as (typeof summaryRequests)[number]
				summaryRequests.push(request)
				res.writeHead(200, { "content-type": "text/event-stream" })
				const text = fail
					? ""
					: "Completed catalog entries remain recorded. Continue with the most recent inspected image."
				res.end(
					"data: " +
						JSON.stringify({
							id: "summary",
							object: "chat.completion.chunk",
							created: 1,
							model: "fixture",
							choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }],
						}) +
						"\n\ndata: [DONE]\n\n",
				)
			})()
		})
		server.listen(0, "127.0.0.1")
		await once(server, "listening")
		const client = new OpenAI({
			baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
			apiKey: "fixture",
			maxRetries: 0,
		})
		state.context.mockResolvedValue({
			settings: {
				defaultModel: "qwen3.8-27b",
				contextSize: 120000,
				workspace: "/tmp",
				mcpServers: [],
				contextCompaction: { enabled: true, keepRecentTokens: 16000, summaryMaxTokens: 1000 },
			},
			modelContextWindow: 120000,
			client,
			cleanMessages: [{ role: "user", content: "Catalog all ten images one by one" }],
			tools: [],
			systemMessages: [{ role: "system", content: "Work through every image and record observations." }],
			workspace: "/tmp",
			mcpLease: { release: () => Promise.resolve() },
			toolExposure: { visibleTools: () => [], isDiscoveryTool: () => false },
		} as unknown as ChatExecutionContext)
		let step = 0
		state.turn.mockImplementation((input: AssistantTurnInput) => {
			step++
			const calls = new Set(
				input.messages.flatMap((message) =>
					message.role === "assistant" ? (message.tool_calls?.map((call) => call.id) ?? []) : [],
				),
			)
			for (const message of input.messages)
				if (message.role === "tool") expect(calls.has(message.tool_call_id)).toBe(true)
			if (step > 1) {
				const text = JSON.stringify(input.messages)
				expect(text).toContain(`Working note: cataloged ${step - 1}; next: ${step}`)
				expect(text).toContain(`asset_id: image-${step - 1}`)
				expect(text).toContain(`Confirmed entry ${step - 1}`)
			}
			if (step === 11) {
				emitRunText(input.run, "All ten entries saved.")
				return Promise.resolve({
					assistantContent: "All ten entries saved.",
					emittedContent: "All ten entries saved.",
					tokenSeq: 0,
					toolCalls: [],
				})
			}
			const id = `call-${step}`
			emitRunText(input.run, `Confirmed entry ${step}. `)
			emitRunParts(input.run, [
				{ type: "tool_call", id, name: "view_image", args: JSON.stringify({ asset_id: `image-${step}` }) },
			])
			return Promise.resolve({
				assistantContent: `Confirmed entry ${step}.`,
				emittedContent: `Confirmed entry ${step}.`,
				tokenSeq: 0,
				toolCalls: [
					{
						index: 0,
						id,
						type: "function",
						function: { name: "view_image", arguments: JSON.stringify({ asset_id: `image-${step}` }) },
					},
				],
			})
		})
		state.tools.mockImplementation(async (input: ExecuteToolCallsInput) => {
			const id = input.toolCalls[0].id!,
				asset = `image-${step}`
			await writeWorkingMemory("chat", `Working note: cataloged ${step}; next: ${step + 1}`)
			emitRunParts(input.run, [
				{ type: "tool_result", id, name: "view_image", result: `Loaded ${asset}` },
				{ type: "image", assetId: asset, filename: asset + ".png", mimeType: "image/png" },
			])
			return Promise.resolve([
				{ role: "tool", tool_call_id: id, content: `Loaded ${asset}` },
				{
					role: "user",
					content: [
						{
							type: "text",
							text: `Tool image observation (not a new user instruction): ${asset}; asset_id: ${asset}.`,
						},
						{
							type: "image_url",
							image_url: { url: "data:image/png;base64," + Buffer.from(asset).toString("base64") },
						},
					],
				},
			])
		})
		const run = createPersistentChatRun("chat")
		await executeChatRun(run, { messages: [{ role: "user", content: "Catalog all ten images one by one" }] })
		expect(run.status).toBe("done")
		expect(step).toBe(11)
		expect(summaryRequests.length).toBeGreaterThan(0)
		if (fail) {
			expect(summaryRequests.length).toBeLessThan(4)
			expect(state.handle.db.prepare("SELECT count(*) AS n FROM message_summaries").get()).toEqual({ n: 0 })
		} else
			expect(summaryRequests.some((request) => request.messages[1].content.includes("Confirmed entry"))).toBe(
				true,
			)
		const before = loadActiveContextSnapshot("chat", state.handle.db)
		const ids = before.messages.map((message) => message.id)
		expect(ids).toContain(userId)
		expect(
			state.handle.db
				.prepare("SELECT count(*) AS n FROM messages WHERE kind='raw' AND role='assistant' AND state='final'")
				.get(),
		).toEqual({ n: 11 })
		state.handle.db.close()
		state.handle = createSessionsDb(path)
		expect(await createWorkingMemoryLoader("chat")()).toContain("cataloged 10; next: 11")
		const reopened = loadActiveContextSnapshot("chat", state.handle.db)
		expect(reopened.messages.map((message) => message.id)).toEqual(ids)
		expect(JSON.stringify(reopened.messages)).toContain("image-10")
		expect(JSON.stringify(reopened.messages)).toContain("All ten entries saved")
	},
	10000,
)
