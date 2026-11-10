import { callTestTool as callBuiltinTool } from "../native-tool-test-support"
import { seedContextImage } from "../../chat/media-context-test-support"
import { coreSoul } from "@clara/shared"
import { modelTestClient } from "../../llm/http-test-support"
import { fixtureIteration } from "./test-support"
import { WorkflowStore } from "./store"
import { ensureUserFolderCopy, writeFolderPlaybookFile } from "../../playbooks/folder-files"
import { workflowErrors } from "./engine"
import policies from "../../../../../data/tools/execution.json"
import { restartTestCoreOwner } from "../../../../server/test-core-owner"
import { settingsMutation } from "../../core/settings-engine"
import { loadDeviceSettings, loadSettings } from "../../core/settings"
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
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { currentUserId } from "../../core/users"
import { createServer, type Server } from "node:http"
import type { ToolResult } from "../types"
import { createRunToolExposure } from "../../chat/tool-exposure"
import { createPersistentChatRun, finishRun, type ChatRun } from "../../chat/run-state"
let modelConnection: import("../../llm/native-request").ModelClient
const mocks = vi.hoisted(() => ({
	dir: "",
	create: vi.fn(),
	call: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
	denied: [] as string[],
	reasoningLevels: ["low", "medium", "xhigh"] as string[],
	defaultReasoningEffort: "xhigh",
	contextSize: undefined as number | undefined,
	mcpUrl: "",
}))
vi.mock("../../core/users", async (original) => ({
	...(await original<typeof import("../../core/users")>()),
	loadProfiles: () => Promise.resolve([]),
}))
vi.mock("../../core/settings", () => ({
	loadDeviceSettings: () => ({
		subconsciousEnabled: true,
		toolPermissions: {
			profiles: {
				chat: { default: "allow", tools: Object.fromEntries(mocks.denied.map((name) => [name, "deny"])) },
			},
		},
	}),
	loadSettings: () =>
		Promise.resolve({
			llmBaseUrl: modelConnection.baseURL,
			llmApiKey: modelConnection.apiKey,
			defaultModel: "test-model",
			reasoningLevels: mocks.reasoningLevels,
			defaultReasoningEffort: mocks.defaultReasoningEffort,
			contextSize: mocks.contextSize,
			workspace: mocks.dir,
			mcpServers: [{ name: "test", transport: "http-adapter", url: mocks.mcpUrl }],
			contextCompaction: { enabled: false },
			toolPermissions: {
				profiles: {
					chat: { default: "allow", tools: Object.fromEntries(mocks.denied.map((name) => [name, "deny"])) },
				},
			},
		}),
}))
vi.mock("../../memory/context", () => ({
	prepareChatRecall: () => Promise.resolve(),
}))
vi.mock("../../instructions/skills", async (original) => ({
	...(await original<typeof import("../../instructions/skills")>()),
	listSkills: () => Promise.resolve([]),
}))
vi.mock("../../integrations/llm", async (original) => ({
	...(await original<typeof import("../../integrations/llm")>()),
	fetchModelContextWindow: () => Promise.resolve(262144),
}))
vi.mock("../../chat/search", () => ({ queueChatEmbeddingIndex: () => undefined }))
type Request = OpenAI.Chat.ChatCompletionCreateParamsStreaming
const requests: Request[] = []
let service: typeof import("../jobs/service")
let queue: typeof import("../../chat/message-queue")
let runtime: typeof import("./runtime")
let deliveryMessageId: number | undefined
let deliveryRunId: string | undefined
const heldRuns: ChatRun[] = []
async function holdWorkflowDelivery(runId: string) {
	const run = await createPersistentChatRun("parent", `${runId}:${crypto.randomUUID()}`)
	heldRuns.push(run)
	deliveryMessageId = run.assistantMessageId
	deliveryRunId = run.id
	return run
}
beforeAll(async () => {
	await seedContextImage("worker-image")
	ensureUserFolderCopy("generate-clara-image")
	writeFolderPlaybookFile(
		"generate-clara-image",
		"playbook.js",
		'await finish({ok:true,text:"Generated image",attachments:[{assetId:"worker-image"}]});',
	)
})

let mcp: Server
beforeEach(async () => {
	mcp = createServer((request, response) => {
		void (async () => {
			response.setHeader("content-type", "application/json")
			if (request.url === "/tools") {
				response.end(
					JSON.stringify({
						tools: [
							{
								name: "counter",
								description: "Test action",
								inputSchema: { type: "object", properties: { value: { type: "number" } } },
							},
						],
					}),
				)
				return
			}
			if (request.url !== "/call") {
				response.writeHead(404).end()
				return
			}
			try {
				let body = ""
				for await (const chunk of request) body += String(chunk)
				const result = (await mocks.call(JSON.parse(body) as unknown)) as { text: string; isError?: boolean }
				response.end(
					JSON.stringify({ isError: result.isError, content: [{ type: "text", text: result.text }] }),
				)
			} catch (error) {
				response.end(JSON.stringify({ isError: true, content: [{ type: "text", text: String(error) }] }))
			}
		})()
	})
	await new Promise<void>((resolve) => mcp.listen(0, "127.0.0.1", resolve))
	const address = mcp.address()
	if (!address || typeof address === "string") throw new Error("Controlled MCP server did not listen")
	mocks.mcpUrl = `http://127.0.0.1:${address.port}`
	const identity = await import("../../core/identity")
	await identity.saveSoulDefinition(coreSoul("SOUL_MARKER"), identity.readIdentity("soul")?.version ?? 0)
	await identity.saveIdentity("user", "USER_MARKER", identity.readIdentity("user")?.version ?? 0)
	modelConnection = await modelTestClient(mocks.create, "test", [{ id: "test-model", context: 262144 }])
	resetTestChatFiles(chatStore())
	vi.clearAllMocks()
	requests.length = 0
	deliveryMessageId = undefined
	deliveryRunId = undefined
	mocks.contextSize = undefined
	mocks.denied = []
	mocks.reasoningLevels = ["low", "medium", "xhigh"]
	mocks.defaultReasoningEffort = "xhigh"
	mocks.dir = mkdtempSync(join(tmpdir(), "clara-worker-runtime-"))
	writeFileSync(join(mocks.dir, "source.txt"), "FILE_MARKER")
	fixtureSession(chatStore(), "parent", "Parent", 1, 1, null)
	fixtureSessionChange(chatStore(), "parent", {
		meta: JSON.parse(JSON.stringify({ advanced_tools_enabled: true })),
		updated_at: 1,
	})
	service = await import("../jobs/service")
	queue = await import("../../chat/message-queue")
	runtime = await import("./runtime")
	mocks.call.mockResolvedValue({ text: '{"value":7}', isError: false, images: [] })
	mocks.create.mockImplementation((request: Request) => {
		requests.push(structuredClone(request))
		return Promise.resolve(response(request))
	})
	await configureNativeSettings()
})
afterEach(async () => {
	await queue.stopChatMessageQueue()
	await service.stopToolJobs()
	for (const run of heldRuns.splice(0)) if (run.status === "running") await finishRun(run, "done")
	mcp.closeAllConnections()
	await new Promise<void>((resolve, reject) => mcp.close((error) => (error ? reject(error) : resolve())))
	vi.restoreAllMocks()
	await new Promise((resolve) => setTimeout(resolve, 0))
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
			["tools_list", { group: "files" }],
			["read_file", { path: join(mocks.dir, "source.txt") }],
			["tools_list", { group: "mcp:test" }],
			["mcp__test__counter", { value: 7 }],
			["tools_list", { group: "context" }],
			["spawn_clara_agent", { prompt: "nested-leaf" }],
			["tools_list", { group: "loops" }],
			[
				"foreach",
				{
					items: [2, 3],
					body: { tool: "mcp__test__counter", args: { value: { $loop: "item" } } },
				},
			],
		] as const
		const next = steps[step]
		if (next) delta = call(next[0], next[1], step)
		if (step === 1) delta.content = "Reading the source.\n"
	} else if (prompt === "media-worker") {
		if (step === 0) delta = call("tools_list", { group: "images" }, step)
		else if (step === 1) delta = call("generate_image", { prompt: "sample" }, step)
	} else if (prompt.startsWith("repeat-media")) {
		if (users.length === 1 && step === 0) delta = call("tools_list", { group: "images" }, step)
		else if (users.length === 1 && step === 1)
			delta = call(
				"generate_image",
				{
					prompt: "first iteration only",
				},
				step,
			)
	} else if (prompt.startsWith("repeat-followup") && users.length === 1) {
		const followup = request.messages.some(
			(message) => typeof message.content === "string" && message.content.includes("test action failed"),
		)
		if (followup) {
			if (step === 2) delta = call("tools_list", { group: "images" }, 2)
			else if (step === 3) delta = call("generate_image", { prompt: "failure follow-up" }, 3)
		} else {
			if (step === 0) delta = call("tools_list", { group: "mcp:test" }, 0)
			else if (step === 1) delta = call("mcp__test__counter", { value: 1 }, 1)
		}
	} else if (prompt.startsWith("repeat-failure")) {
		if (users.length === 1) throw new Error("first iteration failed")
		delta = { content: '{"done":true,"continued":true}' }
	} else if (
		prompt === "waiting-child" &&
		!request.messages.some(
			(message) => typeof message.content === "string" && message.content.includes("test action failed"),
		)
	) {
		if (step === 0) delta = call("tools_list", { group: "mcp:test" }, step)
		else if (step === 1) delta = call("mcp__test__counter", { value: 1 }, step)
	}
	yield {
		id: "test",
		object: "chat.completion.chunk",
		model: "test-model",
		created: 1,
		choices: [{ index: 0, delta, logprobs: null, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
	}
}
async function dispatch(name: string, args: Record<string, unknown>): Promise<ToolResult> {
	await configureNativeSettings()
	return service.dispatchToolJob({
		name,
		args,
		callId: "root",
		owner: {
			userId: currentUserId(),
			runId: deliveryRunId ?? "parent-run",
			messageId: deliveryMessageId,
			sessionId: "parent",
			profile: "chat",
			workspace: mocks.dir,
		},
		resources: [],
		dependencies: [],
	})
}
async function configureNativeSettings() {
	await settingsMutation("write-device", { value: { ...loadDeviceSettings(), ...(await loadSettings()) } })
}
async function enqueue(name: string, args: Record<string, unknown>) {
	await configureNativeSettings()
	return service.enqueueToolJob({
		name,
		args,
		callId: "root",
		owner: {
			userId: currentUserId(),
			runId: deliveryRunId ?? "parent-run",
			messageId: deliveryMessageId,
			sessionId: "parent",
			profile: "chat",
			workspace: mocks.dir,
		},
		resources: [],
		dependencies: [],
	})
}
it("reuses a pending accepted mutation during recovery without repeating admission", async () => {
	const origin = await holdWorkflowDelivery("original-run")
	const path = join(mocks.dir, "recovery-write.txt")
	const store = getToolJobStore()
	const job = store.create({
		name: "write_file",
		args: { path, content: "original" },
		callId: "original",
		owner: {
			userId: currentUserId(),
			sessionId: "parent",
			runId: origin.id,
			messageId: origin.assistantMessageId,
			workspace: mocks.dir,
		},
		resources: [],
		dependencies: [],
	})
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
		const reused = await exposure.dispatch!("write_file", { content: "original", path }, `new-call-${i}`, {
			sessionId: "parent",
			runId: `resumed-${i}`,
			workspace: mocks.dir,
			recoveryJobIds: [job.id],
		})
		expect(reused).toMatchObject({ ok: true })
		expect(reused).not.toHaveProperty("execution")
	}
	await expect(
		exposure.dispatch!("write_file", { path, content: "original" }, "wrong-session", {
			sessionId: "other",
			runId: "wrong",
			workspace: mocks.dir,
			recoveryJobIds: [job.id],
		}),
	).rejects.toThrow("does not belong")
	expect(store.listMetadata().filter((row) => row.name === "write_file")).toHaveLength(1)
	expect(readFileSync(path, "utf8")).toBe("original")
})
it("bounds job controls and loop pages while keeping canonical results available", async () => {
	const origin = await holdWorkflowDelivery("context-controls")
	const store = getToolJobStore()
	const owner = {
		userId: currentUserId(),
		sessionId: "parent",
		runId: origin.id,
		messageId: origin.assistantMessageId,
		workspace: mocks.dir,
	}
	const job = store.create({
		name: "foreach",
		args: {},
		callId: "large",
		owner,
		resources: [],
		dependencies: [],
	})
	const result = {
		ok: true,
		text: "Completed actions",
		data: { output: "x".repeat(3000000) },
		attachments: [{ assetId: "saved-asset" }],
	}
	store.finish(job.id, "succeeded", result)
	for (const name of ["tool_job_status", "tool_job_wait", "tool_job_cancel"]) {
		const output = await callBuiltinTool(name, { job_id: job.id }, { modelFacing: true })
		expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(12000)
		if (name === "tool_job_status") expect(JSON.stringify(output)).toContain(`job:${job.id}:record`)
		else expect(JSON.stringify(output)).not.toContain(`job:${job.id}:result`)
	}
	const directWait = (await callBuiltinTool("tool_job_wait", { job_id: job.id })) as ToolResult
	expect(directWait.data).toEqual(result.data)
	expect(directWait.attachments).toEqual(result.attachments)
	for (let i = 0; i < 100; i++) {
		fixtureIteration(store, job.id, i, "succeeded", { ok: true, text: "Saved", data: { large: "x".repeat(20000) } })
	}
	const output = (await callBuiltinTool(
		"loop_results",
		{ job_id: job.id, limit: 100 },
		{ modelFacing: true },
	)) as ToolResult
	const rows = output.data!.iterations as {
		result_id: string
	}[]
	expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(8000)
	expect(rows.length).toBeLessThan(100)
	expect(output.data!.next_offset).toBe(rows.length)
	expect(rows[0].result_id).toBe(`loop:${job.id}:0:result`)
	expect(store.get(job.id)!.result).toEqual(result)
	const directLoop = (await callBuiltinTool("loop_results", { job_id: job.id, limit: 100 })) as ToolResult
	const directRows = directLoop.data!.iterations as {
		result: ToolResult
	}[]
	expect(directRows).toHaveLength(100)
	expect((directRows[0].result.data!.large as string).length).toBe(20000)
}, 30_000) // Includes 100 durable iterations with large results through Go.
it("runs builtins, MCP, nested agents and nested loops through the normal persistent chat runner", async () => {
	const origin = await holdWorkflowDelivery("all-tools-parent")
	const result = await dispatch("spawn_clara_agent", {
		prompt: "worker-all-tools",
		system_prompt: "WORKER_MARKER",
		reasoning_effort: "xhigh",
	})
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
		expect(request.messages[0].content).toContain('Tool discovery entry points: ["tools_list"]')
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
	const agentJobs = getToolJobStore()
		.list()
		.filter((job) => job.name === "spawn_clara_agent")
	expect(
		agentJobs,
		JSON.stringify(agentJobs.map(({ id, owner, status, deliveredAt }) => ({ id, owner, status, deliveredAt }))),
	).toHaveLength(1)
	expect(agentJobs[0].owner).toMatchObject({ runId: origin.id, messageId: origin.assistantMessageId })
	expect(
		chatStore()
			.list()
			.filter((chat) => !chat.metadata.meta.system)
			.map((chat) => ({ id: chat.metadata.id })),
	).toMatchObject([{ id: "parent" }])
	// The actual parent is the only public run; all generated workers stay internal.
	expect(
		allChatRunRecords()
			.filter((run) => !run.refId?.startsWith("system_worker_"))
			.map(({ id, refId }) => ({ id, refId })),
	).toEqual([{ id: origin.id, refId: "parent" }])
	expect(getToolJobStore().failures()).toHaveLength(0)
}, 30000)
it("executes direct tool loops with no model inference and returns paginated stored results", async () => {
	const result = await dispatch("foreach", {
		items: [1, 2, 3],
		concurrency: 2,
		body: { tool: "mcp__test__counter", args: { value: { $loop: "item" } } },
	})
	expect(result).toMatchObject({ ok: true, data: { completed: 3 } })
	expect(mocks.create).not.toHaveBeenCalled()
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
	const result = await dispatch("repeat", {
		count: 2,
		on_error: "continue",
		body: { prompt: "repeat-failure {{index}}" },
	})
	expect(result).toMatchObject({ ok: false, data: { completed: 2, failed: 1 } })
	const store = getToolJobStore()
	const rows = new WorkflowStore(store).list(String(result.data?.job_id))
	expect(rows.map((row) => row.status)).toEqual(["failed", "succeeded"])
	expect(rows[0].sessionId).toBe(rows[1].sessionId)
	expect(rows[1].result?.data?.json).toEqual({ done: true, continued: true })
	expect(mocks.create).toHaveBeenCalledTimes(2)
}, 15000)
it("keeps a worker waiting until its tool has actually finished", async () => {
	let finish!: (value: unknown) => void
	mocks.call.mockImplementation(
		() =>
			new Promise((resolve) => {
				finish = resolve
			}),
	)
	const waiting = dispatch("spawn_clara_agent", { prompt: "waiting-child" })
	await vi.waitFor(() => expect(mocks.call).toHaveBeenCalledOnce(), { timeout: 5000 })
	expect(requests).toHaveLength(2)
	finish({ text: "completed", isError: false, images: [] })
	expect((await waiting).ok).toBe(true)
	expect(requests).toHaveLength(3)
}, 15000)
it("resumes an accepted worker after Core replacement without running the model twice", async () => {
	await holdWorkflowDelivery("parent-run")
	const admitted = await enqueue("spawn_clara_agent", { prompt: "simple-result" })
	await vi.waitFor(
		() =>
			expect(
				queuedRecords()
					.map(({ status }) => ({ status }))
					.at(0),
			).toEqual({ status: "done" }),
		{ timeout: 5000 },
	)
	await queue.stopChatMessageQueue()
	await service.stopToolJobs()
	queue.startChatMessageQueue()
	await restartTestCoreOwner()
	const completed = await service.waitForToolJob(admitted.id)
	expect(completed.ok).toBe(true)
	expect(getToolJobStore().getMetadata(admitted.id)?.status).toBe("succeeded")
	expect(mocks.create).toHaveBeenCalledOnce()
	expect({ n: fixtureAllRows(chatStore()).filter((row) => row.role === "user").length }).toEqual({ n: 1 })
}, 15000)
it("recovers a queued worker whose admission completed before its checkpoint was linked", async () => {
	await holdWorkflowDelivery("parent-run")
	const store = getToolJobStore()
	const job = store.create({
		name: "spawn_clara_agent",
		args: { prompt: "simple-result" },
		callId: "root",
		owner: {
			userId: currentUserId(),
			runId: deliveryRunId ?? "parent-run",
			messageId: deliveryMessageId,
			sessionId: "parent",
			profile: "chat",
			workspace: mocks.dir,
		},
		resources: [],
		dependencies: [],
	})
	store.claim(job.id)
	store.pending(job.id, [{ kind: "workflow", id: job.id }], { ok: true, text: "accepted" })
	const wake = vi.spyOn(queue, "startChatMessageQueue").mockImplementation(() => undefined)
	store.files.request("workflowPlan", {
		id: job.id,
		running: [],
		userId: currentUserId(),
		policies,
		errors: workflowErrors(),
	})
	wake.mockRestore()
	// Recreate the canonical state left between worker acceptance and the parent
	// checkpoint publication. The accepted receipt remains authoritative.
	store.saveCheckpoint(job.id, {
		"iterations/0/meta.json": {
			index: 0,
			status: "queued",
			childId: null,
			sessionId: null,
			queueId: null,
			hasResult: false,
			resultPreview: null,
			updatedAt: Date.now(),
		},
	})
	queue.startChatMessageQueue()
	expect(new WorkflowStore(store).list(job.id)[0].status).toBe("queued")
	await vi.waitFor(() =>
		expect(
			queuedRecords()
				.map(({ status }) => ({ status }))
				.at(0),
		).toEqual({ status: "done" }),
	)
	await queue.stopChatMessageQueue()
	expect(await service.waitForToolJob(job.id)).toMatchObject({ ok: true, data: { json: { done: true } } })
	expect(mocks.create).toHaveBeenCalledOnce()
	expect({ n: queuedRecords().length }).toEqual({ n: 1 })
}, 15000)
it("inherits the caller's tool permissions in direct loop actions", async () => {
	mocks.denied = ["write_file"]
	const result = await dispatch("foreach", {
		items: ["attempt"],
		body: { tool: "write_file", args: { path: join(mocks.dir, "source.txt"), content: { $loop: "item" } } },
	})
	expect(result.ok).toBe(false)
	expect(readFileSync(join(mocks.dir, "source.txt"), "utf8")).toBe("FILE_MARKER")
}, 15000)
it("cancels a running agent loop and does not start later iterations", async () => {
	await holdWorkflowDelivery("parent-run")
	mocks.create.mockImplementation(
		(
			request: Request,
			options: {
				signal: AbortSignal
			},
		) => {
			requests.push(request)
			return new Promise((_resolve, reject) => {
				options.signal.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), {
					once: true,
				})
			})
		},
	)
	const admitted = await enqueue("foreach", { items: [1, 2, 3], body: { prompt: "blocked {{index}}" } })
	const id = admitted.id
	await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 })
	await service.cancelToolJob(id)
	await service.waitForToolJob(id, undefined, 5000)
	expect(getToolJobStore().getMetadata(id)?.status).toBe("cancelled")
	expect(requests).toHaveLength(1)
	expect(new WorkflowStore(getToolJobStore()).list(id)).toHaveLength(1)
}, 15000)
it("carries a worker's generated image back to its caller", async () => {
	const result = await dispatch("spawn_clara_agent", { prompt: "media-worker" })
	expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "worker-image" }] })
	const workerId = String(result.data?.session_id)
	const rows = fixtureAllRows(chatStore())
		.filter((row) => row.session_id === workerId && row.role === "assistant" && row.state === "final")
		.map(({ content }) => ({ content })) as {
		content: string
	}[]
	expect(rows.some((row) => row.content.includes('"assetId":"worker-image"'))).toBe(true)
}, 15000)
it("keeps repeat child results separate with waiting image generation", async () => {
	const result = await dispatch("repeat", { count: 2, body: { prompt: "repeat-media {{index}}" } })
	expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "worker-image" }] })
	const rows = result.data?.results as { result?: import("../types").ToolResult }[]
	expect(rows).toHaveLength(2)
	expect(rows[0].result?.attachments).toMatchObject([{ assetId: "worker-image" }])
	expect(rows[0].result?.data?.child_job_ids).toHaveLength(1)
	expect(rows[1].result?.attachments).toBeUndefined()
	expect(rows[1].result?.data?.child_job_ids).toEqual([])
	const secondRequest = requests.find(
		(request) =>
			request.messages.filter(
				(message) =>
					message.role === "user" && !isRuntimeObservation(message) && typeof message.content === "string",
			).length === 2,
	)!
	expect(secondRequest.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")).toContain(
		'"kind":"tool_result","name":"generate_image"',
	)
	expect(
		secondRequest.messages.some(
			(message) =>
				message.role === "assistant" &&
				message.tool_calls?.some((tool) => tool.type === "function" && tool.function.name === "generate_image"),
		),
	).toBe(false)
}, 15000)
it("keeps jobs from a failure follow-up in their originating repeat iteration", async () => {
	let finish!: (value: unknown) => void
	const response = new Promise((resolve) => {
		finish = resolve
	})
	mocks.call.mockReturnValue(response)
	const waiting = dispatch("repeat", { count: 2, body: { prompt: "repeat-followup {{index}}" } })
	try {
		await vi.waitFor(() => expect(mocks.call).toHaveBeenCalledOnce(), { timeout: 10_000 })
		expect(requests).toHaveLength(2)
		finish({ isError: true, text: "test action failed", images: [] })
		const store = getToolJobStore()
		const completed = await waiting
		expect(completed.ok).toBe(true)
		const rows = completed.data?.results as { result?: import("../types").ToolResult }[]
		expect(rows[0].result).toMatchObject({
			attachments: [{ assetId: "worker-image" }],
		})
		expect(rows[0].result?.data?.child_job_ids).toHaveLength(2)
		await vi.waitFor(() => expect(store.files.get(String(completed.data?.job_id))?.archived).toBe(true))
		expect(store.children(String(completed.data?.job_id))).toEqual([])
		expect(rows[1].result?.attachments).toBeUndefined()
		expect(rows[1].result?.data?.child_job_ids).toEqual([])
	} finally {
		finish({ isError: true, text: "test action failed", images: [] })
		await waiting.catch(() => undefined)
	}
}, 15000)
it("carries direct loop outputs back to the caller without invoking a model", async () => {
	const result = await dispatch("foreach", {
		items: ["sample"],
		body: { tool: "generate_image", args: { prompt: { $loop: "item" } } },
	})
	expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "worker-image" }] })
	expect(mocks.create).not.toHaveBeenCalled()
}, 15000)
it("returns a child failure in the worker context without an extra failure continuation", async () => {
	mocks.call.mockResolvedValue({ isError: true, text: "test action failed", images: [] })
	const result = await dispatch("spawn_clara_agent", { prompt: "waiting-child" })
	expect(result.ok).toBe(true)
	const rows = getToolJobStore()
		.listMetadata()
		.flatMap((job) => {
			const event = getToolJobStore().files.get(job.id)?.event
			return event ? [{ session_id: event.sessionId, status: event.status }] : []
		})
	expect(rows).toEqual([])
	expect(
		requests.some((request) =>
			request.messages.some(
				(message) => typeof message.content === "string" && message.content.includes("test action failed"),
			),
		),
	).toBe(true)
	expect(getToolJobStore().failures("parent")).toHaveLength(0)
}, 15000)
it("defaults subagents to the lowest configured level rather than the parent's choice", async () => {
	fixtureSessionChange(chatStore(), "parent", {
		meta: JSON.parse(JSON.stringify({ reasoning_effort: "xhigh" })),
		updated_at: 1,
	})
	mocks.reasoningLevels = ["quick", "deep"]
	mocks.defaultReasoningEffort = "deep"
	const result = await dispatch("spawn_clara_agent", { prompt: "effort-default" })
	expect(result.ok, result.text).toBe(true)
	expect(requests[0].reasoning_effort).toBe("quick")
})
it("persists an explicit reasoning level in repeated workers and uses it on every request", async () => {
	const result = await dispatch("repeat", {
		count: 2,
		body: { prompt: "effort-loop {{index}}", reasoning_effort: "medium" },
	})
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
	const result = await dispatch("foreach", {
		items: [1, 2],
		body: { prompt: "effort-item {{item}}", reasoning_effort: "medium" },
	})
	expect(result.ok).toBe(true)
	for (const request of requests) expect(request.reasoning_effort).toBe("medium")
})
it("omits worker effort when the configured model has no reasoning levels", async () => {
	mocks.reasoningLevels = []
	await dispatch("spawn_clara_agent", { prompt: "effort-disabled", reasoning_effort: "xhigh" })
	expect(requests[0]).not.toHaveProperty("reasoning_effort")
})
it("forwards programmatic subagent choices through the durable worker job", async () => {
	await runtime.runClaraAgentJob("effort-programmatic", { reasoningEffort: "medium", parentSessionId: "parent" })
	expect(requests[0].reasoning_effort).toBe("medium")
})

it("sends only named Markdown instructions and the literal prompt to an isolated agent", async () => {
	mocks.contextSize = 4096
	const prompt = "Source material {{item}} " + "original words ".repeat(4000)
	mocks.create.mockResolvedValue({ choices: [{ finish_reason: "stop", message: { content: "Independent answer" } }] })
	const result = await dispatch("spawn_agent", { agent: "magi-melchior", prompt, system_prompt: "MUST_NOT_APPEAR" })
	expect(result).toMatchObject({ ok: true, text: "Independent answer" })
	expect(mocks.create).toHaveBeenCalledOnce()
	const request = mocks.create.mock.calls[0][0] as Request
	const { resolveAgent } = await import("../../instructions/agents")
	const agent = await resolveAgent("magi-melchior", { skills: false })
	expect(request.messages).toEqual([
		{ role: "system", content: agent!.systemPrompt },
		{ role: "user", content: prompt },
	])
	expect(request.tools).toBeUndefined()
	expect(request).not.toHaveProperty("chat_template_overrides")
	expect(request.max_tokens).toBe(32768)
	expect(request.stream).toBe(false)
	expect(
		chatStore()
			.list()
			.filter((c) => c.metadata.id.startsWith("system_worker_")),
	).toHaveLength(0)
}, 15000)
it("runs a prompt-only isolated agent without adding a system message", async () => {
	mocks.create.mockResolvedValue({ choices: [{ finish_reason: "stop", message: { content: "Done" } }] })
	await dispatch("spawn_agent", { prompt: "Only this" })
	const request = mocks.create.mock.calls[0][0] as Request
	expect(request.messages).toEqual([{ role: "user", content: "Only this" }])
}, 15000)
it("runs all four MAGI model requests in sequence with isolated inputs and full context", async () => {
	mocks.contextSize = 4096
	const prompt = "Full memory text, metadata and proposed replacements. ".repeat(2000)
	const responses = [
		"Analysis one.\nVOTE: approve\nREASONING: Preserved.",
		"Analysis two.\nVOTE: approve\nREASONING: Bounded.",
		"Analysis three.\nVOTE: approve\nREASONING: Coherent.",
		"=== MAGI VERDICT ===\nCONSENSUS: approve\nTALLY: 3/3\n=== END VERDICT ===",
	]
	let release!: () => void
	mocks.create.mockImplementation(
		() =>
			new Promise((resolve) => {
				const index = mocks.create.mock.calls.length - 1
				release = () =>
					resolve({ choices: [{ finish_reason: "stop", message: { content: responses[index] } }] })
			}),
	)
	const waiting = dispatch("consult_magi", { prompt, reasoning_effort: "xhigh" })
	for (let i = 0; i < 4; i++) {
		await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(i + 1), { timeout: 5000 })
		const request = mocks.create.mock.calls[i][0] as Request
		expect(request.messages).toHaveLength(2)
		expect(request.tools).toBeUndefined()
		expect(request.max_tokens).toBe(32768)
		expect(request.reasoning_effort).toBe("xhigh")
		if (i < 3) {
			expect(request.messages[1].content).toBe(prompt)
			expect(JSON.stringify(request.messages)).not.toContain("Analysis one.")
		} else {
			const text = request.messages[1].content
			if (typeof text !== "string") throw new Error("Expected the complete reviews as text")
			const body = JSON.parse(text) as { reviews: { response: string }[] }
			expect(body.reviews.map((review) => review.response)).toEqual(responses.slice(0, 3))
		}
		release()
	}
	expect(await waiting).toMatchObject({ ok: true, data: { decision: "approve" } })
}, 20000)

it("does not accept a truncated isolated response as completed work", async () => {
	mocks.create.mockResolvedValue({ choices: [{ finish_reason: "length", message: { content: "Incomplete" } }] })
	const result = await dispatch("spawn_agent", { prompt: "Full task" })
	expect(result.ok).toBe(false)
	expect(result.text).toContain("complete response")
}, 15000)
