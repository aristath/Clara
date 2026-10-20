import { prepareSystemContext } from "./system-context"
import { goalContext } from "./goals"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { fixtureAllRows } from ".//file-test-support"

import { allChatRunRecords } from ".//../observability/chat-run-history"
import { chatStore } from ".//file-store"
import { fixtureSession } from ".//file-test-support"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { afterEach, expect, it, vi } from "vitest"
import OpenAI from "openai"
import { displayText, normalizeContent } from "@clara/shared"
import { GoalStore } from "./goals"
import { createRunToolExposure } from "./tool-exposure"
import type { ChatExecutionContext } from "./context"
import type { ToolJob } from "../tools/jobs/store"
type Handle = ReturnType<typeof import("../core/user-db").createUserStateDb>
const mocks = vi.hoisted(() => ({ handle: null as unknown as Handle, context: vi.fn(), backend: vi.fn() }))
vi.mock("../core/user-db", async (original) => ({
	...(await original<typeof import("../core/user-db")>()),
	getUserStateHandle: () => mocks.handle,
	db: new Proxy(
		{},
		{
			get: (_, key) => {
				const value = mocks.handle.db[key as keyof typeof mocks.handle.db]
				return typeof value === "function" ? value.bind(mocks.handle.db) : value
			},
		},
	),
	stmts: new Proxy({}, { get: (_, key) => mocks.handle.stmts[key as keyof typeof mocks.handle.stmts] }),
}))
vi.mock("./context", () => ({ prepareChatExecutionContext: mocks.context }))
vi.mock("../core/agent-busy", () => ({ beginAgentWork: () => vi.fn() }))
vi.mock("../core/users", async (original) => ({
	...(await original<typeof import("../core/users")>()),
	loadProfiles: () => Promise.resolve([]),
}))
vi.mock("../tools/jobs/backend", () => ({ executeDetachedTool: mocks.backend }))
vi.mock("./search", () => ({ queueChatEmbeddingIndex: vi.fn() }))
vi.mock("./titles", async (original) => ({
	...(await original<typeof import("./titles")>()),
	generateChatTitle: () => Promise.resolve(null),
}))
vi.mock("./background-compaction", () => ({ queueBackgroundContextCompaction: () => Promise.resolve(null) }))
vi.mock("../observability/activity", () => ({ emitActivity: vi.fn() }))
vi.mock("../status/store", () => ({ setClaraStatus: (text: string) => ({ text, updatedAt: Date.now() }) }))
let server: Server | undefined
afterEach(async () => {
	const queue = await import("./message-queue")
	queue.stopChatMessageQueue()
	await (await import("../tools/jobs/service")).stopToolJobs()
	if (server) {
		server.close()
		await once(server, "close")
		server = undefined
	}
	mocks.handle?.db.close()
})

it("runs a streamed goal/status/async-work/wake/complete story through the real server pipeline", async () => {
	const { createUserStateDb } = await import("../core/user-db")
	mocks.handle = createUserStateDb(":memory:")
	fixtureSession(chatStore(), "story", "Story", 1, 1, null)
	const goals = new GoalStore(getToolJobStore())
	let releaseImage!: (value: { ok: boolean; text: string }) => void
	const image = new Promise<{ ok: boolean; text: string }>((resolve) => {
		releaseImage = resolve
	})
	mocks.backend.mockImplementation((job: ToolJob) =>
		job.name === "generate_image" ? image : Promise.resolve({ ok: true, text: "Status set" }),
	)
	const requests: { messages: { role: string; content: unknown }[] }[] = []
	server = createServer((req, res) => {
		void (async () => {
			let body = ""
			for await (const part of req) body += String(part)
			requests.push(JSON.parse(body) as (typeof requests)[number])
			const step = requests.length
			const calls = [
				{
					name: "goal_create",
					args: { objective: "Create a story image", done_when: "Deliver a verified image result" },
				},
				{ name: "set_status", args: { text: "Drawing" } },
				{ name: "generate_image", args: { prompt: "An olive garden" } },
				null,
				{
					name: "goal_complete",
					args: { goal_id: goals.get("story")?.id, result: "Verified story fixture: garden.png" },
				},
				null,
			]
			const call = calls[step - 1]
			res.writeHead(200, { "content-type": "text/event-stream" })
			const chunk = {
				id: `turn-${step}`,
				object: "chat.completion.chunk",
				created: 1,
				model: "fixture",
				choices: [
					{
						index: 0,
						delta: {
							role: "assistant",
							content:
								step === 4
									? "The image is rendering."
									: step === 6
										? "Here is the verified garden image."
										: "Working.",
							...(call
								? {
										tool_calls: [
											{
												index: 0,
												id: `call-${step}`,
												type: "function",
												function: { name: call.name, arguments: JSON.stringify(call.args) },
											},
										],
									}
								: {}),
						},
						finish_reason: call ? "tool_calls" : "stop",
					},
				],
			}
			res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
		})().catch((error: unknown) => {
			res.writeHead(500)
			res.end(String(error))
		})
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address() as { port: number }
	const client = new OpenAI({ baseURL: `http://127.0.0.1:${address.port}/v1`, apiKey: "local-test", maxRetries: 0 })
	mocks.context.mockImplementation(async (input: { sessionId: string }): Promise<ChatExecutionContext> => {
		const lease = {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		}
		const settings: ChatExecutionContext["settings"] = {
			llmBaseUrl: client.baseURL,
			llmApiKey: "local-test",
			workspace: "/tmp",
			defaultModel: "fixture",
			contextSize: 65536,
			mcpServers: [],
			toolPermissions: {
				profiles: { chat: { default: "allow", tools: {}, common: ["set_status", "generate_image"] } },
			},
		}
		const tools = createRunToolExposure({
			mcpLease: lease,
			mcpServers: [],
			toolContext: { sessionId: input.sessionId },
			permissionScope: { profile: "chat", settings },
		})
		const rows = fixtureAllRows(chatStore())
			.filter((row) => row.session_id === input.sessionId && row.role === "user")
			.map(({ role, content }) => ({ role, content })) as { role: "user"; content: string }[]
		const systemContext = () =>
			prepareSystemContext({
				settings,
				workspace: "/tmp",
				sessionId: input.sessionId,
				lease,
				exposure: tools,
				goal: goalContext(input.sessionId),
			})
		const contextFrame = await systemContext()
		return {
			systemContext,
			contextFrame,
			settings,
			modelContextWindow: 65536,
			effectiveTemperature: undefined,
			client,
			cleanMessages: rows.map((row) => ({ role: row.role, content: displayText(normalizeContent(row.content)) })),
			toolContext: { sessionId: input.sessionId },
			toolPermissionScope: { profile: "chat", settings },
			mcpLease: lease,
			toolExposure: tools,
			tools: tools.visibleTools(),
			workspace: "/tmp",
			systemMessages: [{ role: "system", content: contextFrame.render() }],
		}
	})
	const queue = await import("./message-queue")
	const { getToolJobExecutor } = await import("../tools/jobs/service")
	queue.queueChatMessage({
		requestId: "story-request",
		sessionId: "story",
		content: normalizeContent("Draw a garden story"),
	})
	await queue.processChatMessageQueue()
	await vi.waitFor(
		() => {
			const failed = queue.listQueuedChatMessages("story").find((row) => row.error)
			if (failed) throw new Error(failed.error!)
			expect(goals.get("story")?.status).toBe("waiting")
		},
		{ timeout: 5000 },
	)
	expect(requests).toHaveLength(4)
	expect(goals.jobs("story")).toHaveLength(1)
	await getToolJobExecutor().tick()
	await vi.waitFor(() => expect(goals.jobs("story")[0].status).toBe("running"))
	expect(goals.jobs("story")[0].status).toBe("running")
	releaseImage({ ok: true, text: "Verified story fixture: garden.png" })
	await vi.waitFor(() => expect(goals.jobs("story")[0].status).toBe("succeeded"))
	await getToolJobExecutor().tick()
	await queue.processChatMessageQueue()
	await vi.waitFor(() => expect(goals.get("story")?.status).toBe("completed"), { timeout: 5000 })
	await vi.waitFor(() => expect(requests).toHaveLength(6))
	expect(mocks.backend.mock.calls.filter(([job]) => (job as ToolJob).name === "generate_image")).toHaveLength(1)
	expect(JSON.stringify(requests[4].messages)).toContain("Verified story fixture: garden.png")
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 1 })
	await vi.waitFor(() =>
		expect({ n: allChatRunRecords().filter((run) => run.status === "done").length }).toEqual({ n: 2 }),
	)
	expect(goals.get("story")?.result).toContain("garden.png")
	const next = goals.create("story", "Next task", "Verified next result")
	const { createPersistentChatRun, abortChatRun, finishRun } = await import("./run-state")
	const stopped = createPersistentChatRun("story")
	expect(abortChatRun(stopped)).toBe(true)
	expect(goals.get("story")).toMatchObject({ id: next.id, status: "paused" })
	finishRun(stopped, "cancelled")
	await queue.processChatMessageQueue()
	expect(requests).toHaveLength(6)
	const { currentUserId } = await import("../core/users")
	const pending = getToolJobExecutor().store.create({
		name: "generate_image",
		args: {},
		callId: "cleared-image",
		mode: "async",
		owner: { userId: currentUserId(), sessionId: "story", goalId: next.id, runId: stopped.id, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	const { deleteChatMessages } = await import("./sessions")
	expect(deleteChatMessages("story")).toBe(true)
	expect(goals.get("story")).toBeNull()
	await vi.waitFor(() => expect(getToolJobExecutor().store.get(pending.id)?.status).toBe("cancelled"))
	await queue.processChatMessageQueue()
	expect(requests).toHaveLength(6)
}, 15000)
