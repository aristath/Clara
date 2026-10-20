import { isRuntimeObservation } from "@clara/shared"
import { getToolJobStore } from "../jobs/runtime-store"
import { resetTestChatFiles } from "../../chat/file-test-support"
import { fixtureAllRows } from "../../chat/file-test-support"
import { queuedRecords } from "../../chat/queue-store"
import { allChatRunRecords } from "../../chat/../observability/chat-run-history"
import { chatStore } from "../../chat/file-store"
import { fixtureSession, fixtureSessionChange } from "../../chat/file-test-support"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type OpenAI from "openai"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { currentUserId } from "../../core/users"
import type { MCPClientHandle } from "../../integrations/mcp"
import type { ToolResult } from "../types"
import { createRunToolExposure } from "../../chat/tool-exposure"
type Sessions = ReturnType<typeof import("../../core/user-db").createUserStateDb>
const mocks = vi.hoisted(() => ({
	handle: null as unknown as Sessions,
	dir: "",
	create: vi.fn(),
	call: vi.fn(),
	denied: [] as string[],
	reasoningLevels: ["low", "medium", "xhigh"] as string[],
	defaultReasoningEffort: "xhigh",
}))
vi.mock("../../core/user-db", async (original) => {
	const real = await original<typeof import("../../core/user-db")>()
	return {
		...real,
		getUserStateHandle: () => mocks.handle,
		db: new Proxy({} as Sessions["db"], {
			get: (_target, key) => {
				const value: unknown = Reflect.get(mocks.handle.db, key)
				return typeof value === "function"
					? (value as (...args: unknown[]) => unknown).bind(mocks.handle.db)
					: value
			},
		}),
		stmts: new Proxy(
			{},
			{
				get: (_target, key) => Reflect.get(mocks.handle.stmts, key) as unknown,
			},
		),
	}
})
vi.mock("../../core/users", async (original) => ({
	...(await original<typeof import("../../core/users")>()),
	loadProfiles: () => Promise.resolve([]),
}))
vi.mock("../../core/settings", () => ({
	loadSettings: () =>
		Promise.resolve({
			llmBaseUrl: "http://model.invalid/v1",
			defaultModel: "test-model",
			reasoningLevels: mocks.reasoningLevels,
			defaultReasoningEffort: mocks.defaultReasoningEffort,
			workspace: mocks.dir,
			mcpServers: [{ name: "test", command: "unused" }],
			contextCompaction: { enabled: false },
			toolIntentGuard: { enabled: false },
			toolPermissions: {
				profiles: {
					chat: { default: "allow", tools: Object.fromEntries(mocks.denied.map((name) => [name, "deny"])) },
				},
			},
		}),
}))
vi.mock("../../core/identity", async (original) => ({
	...(await original<typeof import("../../core/identity")>()),
	loadIdentity: () => ({ soul: "SOUL_MARKER", user: "USER_MARKER" }),
}))
vi.mock("../../memory/context", () => ({
	loadRecollections: () => Promise.resolve(new Map()),
	recallPendingMemories: () => Promise.resolve(),
}))
vi.mock("../../events/context", () => ({ formatEventContext: () => "" }))
vi.mock("../../instructions/skills", async (original) => ({
	...(await original<typeof import("../../instructions/skills")>()),
	listSkills: () => Promise.resolve([]),
}))
vi.mock("../../integrations/llm", async (original) => ({
	...(await original<typeof import("../../integrations/llm")>()),
	createLLMClient: () => ({ chat: { completions: { create: mocks.create } } }),
	fetchModelContextWindow: () => Promise.resolve(262144),
}))
vi.mock("../../integrations/mcp-pool", () => ({
	acquireMcpPool: () =>
		Promise.resolve({
			handles: () => [testHandle()],
			states: () => [{ name: "test", status: "available" }],
			ensureConnected: () => Promise.resolve(testHandle()),
			release: () => Promise.resolve(),
		}),
}))
vi.mock("../../chat/search", () => ({ queueChatEmbeddingIndex: () => undefined }))
vi.mock("../../integrations/imagegen", () => ({
	generateImage: () => Promise.resolve({ buffer: Buffer.from("fake-image"), jobId: "image-job" }),
}))
vi.mock("../../chat/assets", async (original) => ({
	...(await original<typeof import("../../chat/assets")>()),
	saveAssetBuffer: () => Promise.resolve(testAsset()),
	getAsset: (id: string) => (id === "worker-image" ? testAsset() : null),
	getAssetDataUrl: () => Promise.resolve("data:image/png;base64,pixels"),
}))
function testAsset() {
	return {
		id: "worker-image",
		filename: "image.png",
		mimeType: "image/png",
		sizeBytes: 10,
		url: "/api/assets/worker-image",
	}
}

function testHandle(): MCPClientHandle {
	return {
		name: "test",
		client: { callTool: mocks.call } as unknown as MCPClientHandle["client"],
		tools: [
			{
				name: "counter",
				description: "Test action",
				inputSchema: { type: "object", properties: { value: { type: "number" } } },
			},
		],
	}
}
type Request = OpenAI.Chat.ChatCompletionCreateParamsStreaming
const requests: Request[] = []
let service: typeof import("../jobs/service")
let queue: typeof import("../../chat/message-queue")
let runtime: typeof import("./runtime")
beforeEach(async () => {
	resetTestChatFiles(chatStore())
	vi.clearAllMocks()
	requests.length = 0
	mocks.denied = []
	mocks.reasoningLevels = ["low", "medium", "xhigh"]
	mocks.defaultReasoningEffort = "xhigh"
	mocks.dir = mkdtempSync(join(tmpdir(), "clara-worker-runtime-"))
	writeFileSync(join(mocks.dir, "source.txt"), "FILE_MARKER")
	const { createUserStateDb } = await import("../../core/user-db")
	mocks.handle = createUserStateDb(":memory:")
	fixtureSession(chatStore(), "parent", "Parent", 1, 1, null)
	fixtureSessionChange(chatStore(), "parent", {
		meta: JSON.parse(JSON.stringify({ advanced_tools_enabled: true })),
		updated_at: 1,
	})
	service = await import("../jobs/service")
	queue = await import("../../chat/message-queue")
	runtime = await import("./runtime")
	mocks.call.mockResolvedValue({ content: [{ type: "text", text: '{"value":7}' }] })
	mocks.create.mockImplementation((request: Request) => {
		requests.push(structuredClone(request))
		return Promise.resolve(response(request))
	})
})
afterEach(async () => {
	queue.stopChatMessageQueue()
	await service.stopToolJobs()
	await new Promise((resolve) => setTimeout(resolve, 0))
	mocks.handle.db.close()
	rmSync(mocks.dir, { recursive: true, force: true })
})
function call(
	name: string,
	args: Record<string, unknown>,
	index: number,
): OpenAI.Chat.ChatCompletionChunk.Choice.Delta {
	return {
		tool_calls: [
			{ index: 0, id: "call-" + index, type: "function", function: { name, arguments: JSON.stringify(args) } },
		],
	}
}
function promptText(message: Request["messages"][number] | undefined): string {
	const text = typeof message?.content === "string" ? message.content : ""
	return text
}
async function* response(request: Request): AsyncGenerator<OpenAI.Chat.ChatCompletionChunk> {
	await Promise.resolve()
	const users = request.messages.filter(
		(message) => message.role === "user" && !isRuntimeObservation(message) && typeof message.content === "string",
	)
	const prompt = promptText(users.at(-1))
	const toolResults = request.messages.filter((message) => message.role === "tool")
	const step = toolResults.length
	let delta: OpenAI.Chat.ChatCompletionChunk.Choice.Delta = { content: '{"done":true}' }
	if (prompt === "worker-all-tools") {
		const steps = [
			["tool_search", { query: "read_file" }],
			["read_file", { path: join(mocks.dir, "source.txt") }],
			["tool_search", { query: "mcp__test__counter" }],
			["mcp__test__counter", { value: 7 }],
			["tool_search", { query: "spawn_agent" }],
			["spawn_agent", { prompt: "nested-leaf" }],
			["tool_search", { query: "foreach" }],
			[
				"foreach",
				{
					items: [2, 3],
					body: { tool: "mcp__test__counter", args: { value: { $loop: "item" } } },
					_execution: { mode: "wait" },
				},
			],
		] as const
		const next = steps[step]
		if (next) delta = call(next[0], next[1], step)
		if (step === 1) delta.content = "Reading the source.\n"
	} else if (prompt === "media-worker") {
		if (step === 0) delta = call("tool_search", { query: "generate_image" }, step)
		else if (step === 1) delta = call("generate_image", { prompt: "sample", _execution: { mode: "wait" } }, step)
	} else if (prompt.startsWith("repeat-media")) {
		if (users.length === 1 && step === 0) delta = call("tool_search", { query: "generate_image" }, step)
		else if (users.length === 1 && step === 1)
			delta = call(
				"generate_image",
				{
					prompt: "first iteration only",
					_execution: { mode: prompt.startsWith("repeat-media-async") ? "async" : "wait" },
				},
				step,
			)
	} else if (prompt.startsWith("repeat-followup") && users.length === 1) {
		if (step === 0) delta = call("tool_search", { query: "mcp__test__counter" }, step)
		else if (step === 1) delta = call("mcp__test__counter", { value: 1, _execution: { mode: "async" } }, step)
		else if (
			request.messages.some(
				(message) => typeof message.content === "string" && message.content.includes("test action failed"),
			)
		) {
			if (step === 2) delta = call("tool_search", { query: "generate_image" }, step)
			else if (step === 3)
				delta = call("generate_image", { prompt: "failure follow-up", _execution: { mode: "async" } }, step)
		}
	} else if (prompt.startsWith("repeat-failure")) {
		if (users.length === 1) throw new Error("first iteration failed")
		delta = { content: '{"done":true,"continued":true}' }
	} else if (prompt === "async-child") {
		if (step === 0) delta = call("tool_search", { query: "mcp__test__counter" }, step)
		else if (step === 1) delta = call("mcp__test__counter", { value: 1, _execution: { mode: "async" } }, step)
	}
	yield {
		id: "test",
		object: "chat.completion.chunk",
		model: "test-model",
		created: 1,
		choices: [{ index: 0, delta, logprobs: null, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
	}
}
async function dispatch(
	name: string,
	args: Record<string, unknown>,
	mode: "async" | "wait" = "async",
): Promise<ToolResult> {
	return service.dispatchToolJob({
		name,
		args,
		mode,
		callId: "root",
		owner: {
			userId: currentUserId(),
			runId: "parent-run",
			sessionId: "parent",
			profile: "chat",
			workspace: mocks.dir,
		},
		resources: [],
		dependencies: [],
	})
}

it("reuses a recovered accepted mutation after removing execution options, without writing twice", async () => {
	const path = join(mocks.dir, "recovery-write.txt")
	const result = await dispatch("write_file", { path, content: "original" }, "wait")
	const jobId = result.resultId!.split(":")[1]
	writeFileSync(path, "new target state")
	const exposure = createRunToolExposure({
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
	})
	for (let i = 0; i < 3; i++) {
		const reused = await exposure.dispatch!(
			"write_file",
			{ content: "original", path, _execution: { mode: "async" } },
			`new-call-${i}`,
			{ sessionId: "parent", runId: `resumed-${i}`, workspace: mocks.dir, recoveryJobIds: [jobId] },
		)
		expect(reused).toMatchObject({ ok: true, resultId: result.resultId })
	}
	await expect(
		exposure.dispatch!("write_file", { path, content: "original" }, "wrong-session", {
			sessionId: "other",
			runId: "wrong",
			workspace: mocks.dir,
			recoveryJobIds: [jobId],
		}),
	).rejects.toThrow("does not belong")
	await expect(
		exposure.dispatch!("read_tool_result", { result_id: result.resultId, _execution: { mode: "async" } }, "read", {
			sessionId: "parent",
			runId: "read",
			workspace: mocks.dir,
		}),
	).rejects.toThrow("immediate wait")
	expect(readFileSync(path, "utf8")).toBe("new target state")
	expect(
		service
			.getToolJobExecutor()
			.store.list()
			.filter((job) => job.name === "write_file"),
	).toHaveLength(1)
})

it("bounds job controls and loop pages while keeping canonical results available", async () => {
	const store = service.getToolJobExecutor().store
	const owner = { userId: currentUserId(), sessionId: "parent", runId: "context-controls", workspace: mocks.dir }
	const job = store.create({
		name: "foreach",
		args: {},
		callId: "large",
		mode: "wait",
		owner,
		resources: [],
		dependencies: [],
	})
	const result = {
		ok: true,
		text: "Completed actions",
		data: { output: "x".repeat(3_000_000) },
		attachments: [{ assetId: "saved-asset" }],
	}
	store.finish(job.id, "succeeded", result)
	const { toolJobTools } = await import("../jobs")
	for (const name of ["tool_job_status", "tool_job_wait", "tool_job_cancel"]) {
		const output = await toolJobTools
			.find((tool) => tool.name === name)!
			.execute({ job_id: job.id }, { modelFacing: true })
		expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(12_000)
		expect(JSON.stringify(output)).toContain(`job:${job.id}:result`)
	}
	const directWait = (await toolJobTools
		.find((tool) => tool.name === "tool_job_wait")!
		.execute({ job_id: job.id })) as ToolResult
	expect(directWait.data).toEqual(result.data)
	expect(directWait.attachments).toEqual(result.attachments)
	const { WorkflowStore } = await import("./store")
	const iterations = new WorkflowStore(store)
	for (let i = 0; i < 100; i++) {
		iterations.ensure(job.id, i)
		iterations.finish(job.id, i, "succeeded", { ok: true, text: "Saved", data: { large: "x".repeat(20_000) } })
	}
	const { loopTools } = await import("../loops")
	const output = (await loopTools
		.find((tool) => tool.name === "loop_results")!
		.execute({ job_id: job.id, limit: 100 }, { modelFacing: true })) as ToolResult
	const rows = output.data!.iterations as { result_id: string }[]
	expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(8_000)
	expect(rows.length).toBeLessThan(100)
	expect(output.data!.next_offset).toBe(rows.length)
	expect(rows[0].result_id).toBe(`loop:${job.id}:0:result`)
	expect(store.get(job.id)!.result).toEqual(result)
	const directLoop = (await loopTools
		.find((tool) => tool.name === "loop_results")!
		.execute({ job_id: job.id, limit: 100 })) as ToolResult
	const directRows = directLoop.data!.iterations as { result: ToolResult }[]
	expect(directRows).toHaveLength(100)
	expect((directRows[0].result.data!.large as string).length).toBe(20_000)
})
it("runs builtins, MCP, nested agents and nested loops through the normal persistent chat runner", async () => {
	const result = await dispatch(
		"spawn_agent",
		{ prompt: "worker-all-tools", system_prompt: "WORKER_MARKER", reasoning_effort: "xhigh" },
		"wait",
	)
	expect(result).toMatchObject({ ok: true, data: { json: { done: true } } })
	expect(mocks.call).toHaveBeenCalledTimes(3)
	expect(mocks.call.mock.calls.map((args: unknown[]) => args[0])).toEqual([
		expect.objectContaining({ name: "counter", arguments: { value: 7 } }),
		expect.objectContaining({ name: "counter", arguments: { value: 2 } }),
		expect.objectContaining({ name: "counter", arguments: { value: 3 } }),
	])
	const first = requests.find((request) =>
		request.messages.some((message) => promptText(message) === "worker-all-tools"),
	)!
	expect(first.reasoning_effort).toBe("xhigh")
	for (const request of requests) {
		expect(request.messages[0].content).toContain('Tool discovery entry points: ["tool_search"]')
		expect(request.messages[0].content).not.toContain('"mcp__test__counter"')
	}
	const nested = requests.find((request) =>
		request.messages.some((message) => promptText(message) === "nested-leaf"),
	)!
	expect(nested.reasoning_effort).toBe("low")
	for (const marker of ["WORKER_MARKER", "SOUL_MARKER", "USER_MARKER"])
		expect(first.messages[0].content).toContain(marker)
	expect(
		requests.some((request) =>
			request.messages.some(
				(message) =>
					message.role === "tool" &&
					typeof message.content === "string" &&
					message.content.includes("FILE_MARKER"),
			),
		),
	).toBe(true)
	expect(
		service
			.getToolJobExecutor()
			.store.list()
			.filter((job) => job.name === "spawn_agent"),
	).toHaveLength(2)
	expect(
		chatStore()
			.list()
			.filter((chat) => !chat.metadata.meta.system)
			.map((chat) => ({ id: chat.metadata.id })),
	).toMatchObject([{ id: "parent" }])
	expect(allChatRunRecords().filter((run) => !run.refId?.startsWith("system_worker_"))).toHaveLength(0)
	expect(service.getToolJobExecutor().store.failures()).toHaveLength(0)
}, 30000)
it("executes direct tool loops with no model inference and returns paginated stored results", async () => {
	const result = await dispatch(
		"foreach",
		{ items: [1, 2, 3], concurrency: 2, body: { tool: "mcp__test__counter", args: { value: { $loop: "item" } } } },
		"wait",
	)
	expect(result).toMatchObject({ ok: true, data: { completed: 3 } })
	expect(mocks.create).not.toHaveBeenCalled()
	const { callBuiltinTool } = await import("../registry")
	const page = await callBuiltinTool("loop_results", { job_id: result.data?.job_id, limit: 2 })
	expect(page).toMatchObject({
		ok: true,
		data: {
			total: 3,
			next_offset: 2,
			iterations: [
				{ index: 0, status: "succeeded" },
				{ index: 1, status: "succeeded" },
			],
		},
	})
}, 15000)
it("continues repeated agent work after an error while retaining its conversation", async () => {
	const result = await dispatch(
		"repeat",
		{ count: 2, on_error: "continue", body: { prompt: "repeat-failure {{index}}" } },
		"wait",
	)
	expect(result).toMatchObject({ ok: false, data: { completed: 2, failed: 1 } })
	const store = service.getToolJobExecutor().store
	const rows = runtime.workflowCoordinator(store).iterations.list(String(result.data?.job_id))
	expect(rows.map((row) => row.status)).toEqual(["failed", "succeeded"])
	expect(rows[0].sessionId).toBe(rows[1].sessionId)
	expect(rows[1].result?.data?.json).toEqual({ done: true, continued: true })
	expect(mocks.create).toHaveBeenCalledTimes(2)
}, 15000)
it("keeps a worker pending until its accepted async child has actually finished", async () => {
	let finish!: (value: unknown) => void
	mocks.call.mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = resolve
			}),
	)
	const ack = await dispatch("spawn_agent", { prompt: "async-child" })
	const executor = service.getToolJobExecutor()
	await vi.waitFor(() => expect(mocks.call).toHaveBeenCalledOnce(), { timeout: 5000 })
	await vi.waitFor(() => expect(requests).toHaveLength(3))
	expect(executor.store.get(String(ack.data?.job_id))?.status).toBe("pending")
	finish({ content: [{ type: "text", text: "completed" }] })
	expect((await executor.wait(String(ack.data?.job_id))).status).toBe("succeeded")
}, 15000)
it("resumes an accepted worker after executor restart without running the model twice", async () => {
	const ack = await dispatch("spawn_agent", { prompt: "simple-result" })
	await vi.waitFor(
		() =>
			expect(
				queuedRecords()
					.map(({ status }) => ({ status }))
					.at(0),
			).toEqual({ status: "done" }),
		{ timeout: 5000 },
	)
	queue.stopChatMessageQueue()
	await service.stopToolJobs()
	queue.startChatMessageQueue()
	const completed = await service.getToolJobExecutor().wait(String(ack.data?.job_id))
	expect(completed.status).toBe("succeeded")
	expect(mocks.create).toHaveBeenCalledOnce()
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 1 })
}, 15000)
it("recovers a queued worker whose admission completed before its checkpoint was linked", async () => {
	const { WorkflowStore } = await import("./store")
	const store = getToolJobStore()
	const job = store.create({
		name: "spawn_agent",
		args: { prompt: "simple-result" },
		callId: "root",
		mode: "wait",
		owner: {
			userId: currentUserId(),
			runId: "parent-run",
			sessionId: "parent",
			profile: "chat",
			workspace: mocks.dir,
		},
		resources: [],
		dependencies: [],
	})
	store.claim(job.id)
	store.pending(job.id, [{ kind: "workflow", id: job.id }], { ok: true, text: "accepted" })
	const controller = new AbortController()
	const link = vi.spyOn(WorkflowStore.prototype, "link").mockImplementationOnce(() => {
		controller.abort()
		throw new DOMException("interrupted after worker admission", "AbortError")
	})
	const first = runtime.workflowCoordinator(store)
	await expect(first.poll(store.get(job.id)!, controller.signal)).rejects.toThrow(
		"interrupted after worker admission",
	)
	link.mockRestore()
	expect(first.iterations.list(job.id)[0].status).toBe("queued")
	await vi.waitFor(() =>
		expect(
			queuedRecords()
				.map(({ status }) => ({ status }))
				.at(0),
		).toEqual({ status: "done" }),
	)
	queue.stopChatMessageQueue()
	const resumed = runtime.workflowCoordinator(getToolJobStore())
	expect(await resumed.poll(store.get(job.id)!, new AbortController().signal)).toBeNull()
	expect(await resumed.poll(store.get(job.id)!, new AbortController().signal)).toMatchObject({
		ok: true,
		data: { json: { done: true } },
	})
	expect(mocks.create).toHaveBeenCalledOnce()
	expect({ n: queuedRecords().length }).toEqual({ n: 1 })
}, 15000)
it("inherits the caller's tool permissions in direct loop actions", async () => {
	mocks.denied = ["write_file"]
	const result = await dispatch(
		"foreach",
		{
			items: ["attempt"],
			body: { tool: "write_file", args: { path: join(mocks.dir, "source.txt"), content: { $loop: "item" } } },
		},
		"wait",
	)
	expect(result.ok).toBe(false)
	expect(readFileSync(join(mocks.dir, "source.txt"), "utf8")).toBe("FILE_MARKER")
}, 15000)

it("cancels a running agent loop and does not start later iterations", async () => {
	mocks.create.mockImplementation((request: Request, options: { signal: AbortSignal }) => {
		requests.push(request)
		return new Promise((_resolve, reject) => {
			options.signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), {
				once: true,
			})
		})
	})
	const ack = await dispatch("foreach", { items: [1, 2, 3], body: { prompt: "blocked {{index}}" } })
	const id = String(ack.data?.job_id)
	await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 })
	await service.cancelToolJob(id)
	const completed = await service.getToolJobExecutor().wait(id, undefined, 5000)
	expect(completed.status).toBe("cancelled")
	expect(requests).toHaveLength(1)
	expect(runtime.workflowCoordinator(service.getToolJobExecutor().store).iterations.list(id)).toHaveLength(1)
}, 15000)

it("carries a worker's generated image back to its caller", async () => {
	const result = await dispatch("spawn_agent", { prompt: "media-worker" }, "wait")
	expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "worker-image" }] })
	const workerId = String(result.data?.session_id)
	const rows = fixtureAllRows(chatStore())
		.filter(
			(row) =>
				row.session_id === workerId && row.role === "assistant" && row.state === "final" && row.kind === "raw",
		)
		.map(({ content }) => ({ content })) as { content: string }[]
	expect(rows.some((row) => row.content.includes('"assetId":"worker-image"'))).toBe(true)
}, 15000)

it.each(["wait", "async"])(
	"keeps repeat child results separate with %s image generation",
	async (mode) => {
		const result = await dispatch(
			"repeat",
			{ count: 2, body: { prompt: "repeat-media-" + mode + " {{index}}" } },
			"wait",
		)
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "worker-image" }] })
		const rows = runtime
			.workflowCoordinator(service.getToolJobExecutor().store)
			.iterations.list(String(result.data?.job_id))
		expect(rows[0].sessionId).toBe(rows[1].sessionId)
		expect(rows[0].result?.attachments).toMatchObject([{ assetId: "worker-image" }])
		expect(rows[0].result?.data?.child_job_ids).toHaveLength(1)
		expect(rows[1].result?.attachments).toBeUndefined()
		expect(rows[1].result?.data?.child_job_ids).toEqual([])
		const secondRequest = requests.find(
			(request) =>
				request.messages.filter(
					(message) =>
						message.role === "user" &&
						!isRuntimeObservation(message) &&
						typeof message.content === "string",
				).length === 2,
		)!
		expect(
			secondRequest.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"),
		).toContain('"kind":"tool_call","name":"generate_image"')
		expect(
			secondRequest.messages.some(
				(message) =>
					message.role === "assistant" &&
					message.tool_calls?.some(
						(tool) => tool.type === "function" && tool.function.name === "generate_image",
					),
			),
		).toBe(false)
	},
	15000,
)

it("keeps jobs from a failure follow-up in their originating repeat iteration", async () => {
	let finish!: (value: unknown) => void
	mocks.call.mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = resolve
			}),
	)
	const ack = await dispatch("repeat", { count: 2, body: { prompt: "repeat-followup {{index}}" } })
	await vi.waitFor(() => expect(mocks.call).toHaveBeenCalledOnce())
	await vi.waitFor(() =>
		expect(
			queuedRecords()
				.map(({ status }) => ({ status }))
				.at(0),
		).toEqual({
			status: "done",
		}),
	)
	finish({ isError: true, content: [{ type: "text", text: "test action failed" }] })
	const store = service.getToolJobExecutor().store
	const completed = await service.getToolJobExecutor().wait(String(ack.data?.job_id), undefined, 10000)
	expect(completed.status).toBe("succeeded")
	const rows = runtime.workflowCoordinator(store).iterations.list(completed.id)
	const firstJobs = store.children(completed.id, rows[0].sessionId!, 0)
	expect(firstJobs.map((job) => job.name)).toEqual(["mcp__test__counter", "generate_image"])
	expect(firstJobs[0].owner.runId).not.toBe(firstJobs[1].owner.runId)
	expect(rows[0].result).toMatchObject({
		attachments: [{ assetId: "worker-image" }],
		data: { child_job_ids: firstJobs.map((job) => job.id) },
	})
	expect(rows[1].result?.attachments).toBeUndefined()
	expect(rows[1].result?.data?.child_job_ids).toEqual([])
}, 15000)

it("carries direct loop outputs back to the caller without invoking a model", async () => {
	const result = await dispatch(
		"foreach",
		{ items: ["sample"], body: { tool: "generate_image", args: { prompt: { $loop: "item" } } } },
		"wait",
	)
	expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "worker-image" }] })
	expect(mocks.create).not.toHaveBeenCalled()
}, 15000)

it("routes background child failure into the worker context and acknowledges it once", async () => {
	mocks.call.mockResolvedValue({ isError: true, content: [{ type: "text", text: "test action failed" }] })
	const result = await dispatch("spawn_agent", { prompt: "async-child" }, "wait")
	expect(result.ok).toBe(true)
	const rows = service
		.getToolJobExecutor()
		.store.listMetadata()
		.flatMap((job) => {
			const event = service.getToolJobExecutor().store.files.get(job.id)?.event
			return event ? [{ session_id: event.sessionId, status: event.status }] : []
		})
	expect(rows).toEqual([{ session_id: result.data?.session_id, status: "done" }])
	expect(
		requests.some((request) =>
			request.messages.some(
				(message) => typeof message.content === "string" && message.content.includes("test action failed"),
			),
		),
	).toBe(true)
	expect(service.getToolJobExecutor().store.failures("parent")).toHaveLength(0)
}, 15000)

it("defaults subagents to the lowest configured level rather than the parent's choice", async () => {
	fixtureSessionChange(chatStore(), "parent", {
		meta: JSON.parse(JSON.stringify({ reasoning_effort: "xhigh" })),
		updated_at: 1,
	})
	mocks.reasoningLevels = ["quick", "deep"]
	mocks.defaultReasoningEffort = "deep"
	const result = await dispatch("spawn_agent", { prompt: "effort-default" }, "wait")
	expect(result.ok).toBe(true)
	expect(requests[0].reasoning_effort).toBe("quick")
})

it("persists an explicit reasoning level in repeated workers and uses it on every request", async () => {
	const result = await dispatch(
		"repeat",
		{ count: 2, body: { prompt: "effort-loop {{index}}", reasoning_effort: "medium" } },
		"wait",
	)
	expect(result).toMatchObject({ ok: true, data: { completed: 2 } })
	expect(requests).toHaveLength(2)
	for (const request of requests) expect(request.reasoning_effort).toBe("medium")
	const rows = chatStore()
		.list()
		.filter((chat) => chat.metadata.id.startsWith("system_worker_"))
		.map((chat) => ({ meta: JSON.stringify(chat.metadata.meta) })) as {
		meta: string
	}[]
	expect(rows).toHaveLength(1)
	expect(JSON.parse(rows[0].meta)).toMatchObject({ reasoning_effort: "medium", system: { iteration: 1 } })
})

it("uses the requested effort for each foreach worker", async () => {
	const result = await dispatch(
		"foreach",
		{ items: [1, 2], body: { prompt: "effort-item {{item}}", reasoning_effort: "medium" } },
		"wait",
	)
	expect(result.ok).toBe(true)
	for (const request of requests) expect(request.reasoning_effort).toBe("medium")
})

it("omits worker effort when the configured model has no reasoning levels", async () => {
	mocks.reasoningLevels = []
	await dispatch("spawn_agent", { prompt: "effort-disabled", reasoning_effort: "xhigh" }, "wait")
	expect(requests[0]).not.toHaveProperty("reasoning_effort")
})

it("forwards programmatic subagent choices through the durable worker job", async () => {
	await runtime.runAgentJob("effort-programmatic", { reasoningEffort: "medium", parentSessionId: "parent" })
	expect(requests[0].reasoning_effort).toBe("medium")
})
