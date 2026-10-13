import { beforeEach, describe, expect, it, vi } from "vitest"
import Database from "better-sqlite3"
import { ToolJobStore } from "../tools/jobs/store"
import { currentUserId } from "../core/users"
import type { AssistantTurnInput } from "./assistant-turn"
import type { ChatExecutionContext } from "./context"
import type { ChatRun, SteeredMessage } from "./run-state"
import { TOOL_RECOVERY_INSTRUCTIONS } from "./tool-checkpoints"
import type { ExecuteToolCallsInput } from "./tool-execution"
import type { GoalStore } from "./goals"

const mocks = vi.hoisted(() => ({
	goalStore: null as GoalStore | null,
	beginAgentWork: vi.fn(),
	finishAgentWork: vi.fn(),
	wakeScheduler: vi.fn(),
	queueChatEmbeddingIndex: vi.fn(),
	prepareChatExecutionContext: vi.fn(),
	streamAssistantTurn: vi.fn(),
	executeToolCalls: vi.fn(),
	compactConversation: vi.fn(),
	compactStoredConversation: vi.fn(),
	recoverBoundedContext: vi.fn(),
	recordContextDiagnostic: vi.fn(),
	boundedSummaryMaxTokens: vi.fn(),
	estimateTokens: vi.fn(),
	estimateRequestTokens: vi.fn(),
	estimateRequestSafetyTokens: vi.fn(),
	resolveEffectiveContextWindow: vi.fn(),
	resolvePlanningContextWindow: vi.fn(),
	compactionThreshold: vi.fn(),
	contextSafetyMargin: vi.fn(),
	isContextSizeError: vi.fn(
		(error: unknown) =>
			error instanceof Error && /maximum context length|context_length_exceeded/i.test(error.message),
	),
	emitChatActivity: vi.fn(),
	emitRunCompact: vi.fn(),
	emitRunError: vi.fn(),
	emitRunNotice: vi.fn(),
	emitRunSteer: vi.fn(),
	emitRunText: vi.fn(),
	emitRunParts: vi.fn(),
	finishRun: vi.fn(),
	reanchorAssistantMessage: vi.fn(),
	drainSteeringQueue: vi.fn(),
	enqueueSteer: vi.fn(),
	splitAssistantMessage: vi.fn(),
	messageParamText: vi.fn(),
	toWireMessages: vi.fn(),
	generateChatTitle: vi.fn(),
	getSessionsHandle: vi.fn(),
	replaceChatMessages: vi.fn(),
	loadChatMessages: vi.fn(),
	getChatSession: vi.fn(),
	activateContextSummary: vi.fn(),
	loadActiveContext: vi.fn(),
	loadActiveContextSnapshot: vi.fn(),
	queueBackgroundContextCompaction: vi.fn(),
	fetchModelContextWindow: vi.fn(),
	releaseMcpLease: vi.fn(),
}))
vi.mock("./goals", async (original) => {
	const real = await original<typeof import("./goals")>()
	return {
		...real,
		getSessionGoal: (id?: string) => (id ? (mocks.goalStore?.get(id) ?? null) : null),
		goalContext: (id: string, visibleMessages: AssistantTurnInput["messages"]) =>
			mocks.goalStore ? real.goalContext(id, visibleMessages) : null,
		sessionGoalStore: () => mocks.goalStore ?? { latestUserMessage: () => null, activateForUserReply: vi.fn() },
	}
})

vi.mock("../core/agent-busy", () => ({
	beginAgentWork: mocks.beginAgentWork,
}))

vi.mock("../scheduling/scheduler", () => ({
	wakeScheduler: mocks.wakeScheduler,
}))

vi.mock("./search", () => ({
	queueChatEmbeddingIndex: mocks.queueChatEmbeddingIndex,
}))

vi.mock("./context", () => ({
	prepareChatExecutionContext: mocks.prepareChatExecutionContext,
}))

vi.mock("./assistant-turn", () => ({
	streamAssistantTurn: mocks.streamAssistantTurn,
}))

vi.mock("./tool-execution", () => ({
	executeToolCalls: mocks.executeToolCalls,
}))

vi.mock("./compaction", () => ({
	compactConversation: mocks.compactConversation,
	compactStoredConversation: mocks.compactStoredConversation,
	boundedSummaryMaxTokens: mocks.boundedSummaryMaxTokens,
	estimateTokens: mocks.estimateTokens,
	estimateRequestTokens: mocks.estimateRequestTokens,
	estimateRequestSafetyTokens: mocks.estimateRequestSafetyTokens,
	resolveEffectiveContextWindow: mocks.resolveEffectiveContextWindow,
	resolvePlanningContextWindow: mocks.resolvePlanningContextWindow,
	compactionThreshold: mocks.compactionThreshold,
	contextSafetyMargin: mocks.contextSafetyMargin,
	isContextSizeError: mocks.isContextSizeError,
}))

vi.mock("./request-budget", async (original) => ({
	...(await original<typeof import("./request-budget")>()),
	assertRequestBudget: vi.fn(),
}))

vi.mock("./context-fallback", () => ({ recoverBoundedContext: mocks.recoverBoundedContext }))
vi.mock("./context-diagnostics", () => ({ recordContextDiagnostic: mocks.recordContextDiagnostic }))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
	emitRunCompact: mocks.emitRunCompact,
	emitRunError: mocks.emitRunError,
	emitRunNotice: mocks.emitRunNotice,
	emitRunSteer: mocks.emitRunSteer,
	emitRunText: mocks.emitRunText,
	emitRunParts: mocks.emitRunParts,
	finishRun: mocks.finishRun,
	reanchorAssistantMessage: mocks.reanchorAssistantMessage,
	drainSteeringQueue: mocks.drainSteeringQueue,
	enqueueSteer: mocks.enqueueSteer,
	splitAssistantMessage: mocks.splitAssistantMessage,
}))

vi.mock("./messages", () => ({
	messageParamText: mocks.messageParamText,
	toWireMessages: mocks.toWireMessages,
}))

vi.mock("./titles", () => ({
	generateChatTitle: mocks.generateChatTitle,
}))

vi.mock("../core/user-db", () => ({
	getSessionsHandle: mocks.getSessionsHandle,
}))

vi.mock("./sessions", () => ({
	replaceChatMessages: mocks.replaceChatMessages,
	loadChatMessages: mocks.loadChatMessages,
	getChatSession: mocks.getChatSession,
}))

vi.mock("./context-store", () => ({
	activateContextSummary: mocks.activateContextSummary,
	loadActiveContext: mocks.loadActiveContext,
	loadActiveContextSnapshot: mocks.loadActiveContextSnapshot,
	StaleContextSnapshotError: class StaleContextSnapshotError extends Error {},
}))

vi.mock("./background-compaction", () => ({
	queueBackgroundContextCompaction: mocks.queueBackgroundContextCompaction,
}))

vi.mock("../integrations/llm", () => ({
	fetchModelContextWindow: mocks.fetchModelContextWindow,
}))

function fakeRun(): ChatRun {
	return {
		id: "chat-run-1",
		sessionId: "",
		assistantMessageId: 0,
		rootAssistantMessageId: 0,
		abort: new AbortController(),
		streamEvents: [],
		messageEventStart: 0,
		listeners: new Set(),
		phase: "preparing",
		status: "running",
		createdAt: 1000,
		updatedAt: 1000,
		assistantContent: "",
		pendingMessageEvents: [],
		pendingMessageFlush: null,
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: true,
	}
}

describe("chat execution", () => {
	beforeEach(() => {
		mocks.goalStore = null
		vi.clearAllMocks()
		mocks.beginAgentWork.mockReturnValue(mocks.finishAgentWork)
		mocks.getSessionsHandle.mockReturnValue({ id: "user-store" })
		mocks.replaceChatMessages.mockReturnValue(true)
		mocks.loadChatMessages.mockReturnValue([])
		mocks.activateContextSummary.mockReturnValue({ summaryMessageId: 90, snapshotId: 91, highWaterMessageId: 13 })
		mocks.loadActiveContext.mockReturnValue([])
		mocks.loadActiveContextSnapshot.mockReturnValue({ snapshotId: null, highWaterMessageId: null, messages: [] })
		mocks.queueBackgroundContextCompaction.mockResolvedValue(null)
		mocks.fetchModelContextWindow.mockResolvedValue(8_000)
		mocks.estimateRequestTokens.mockReturnValue(0)
		mocks.estimateRequestSafetyTokens.mockReturnValue(0)
		mocks.recoverBoundedContext.mockImplementation((messages: AssistantTurnInput["messages"]) => ({
			messages,
			safetyTokens: 100,
			omittedMessages: 0,
			reducedMessages: 0,
		}))
		mocks.resolveEffectiveContextWindow.mockReturnValue(262_144)
		mocks.resolvePlanningContextWindow.mockImplementation(
			(configured: number | undefined, discovered: number | undefined) =>
				(configured && configured > 0 ? configured : discovered) ?? 16_384,
		)
		mocks.compactionThreshold.mockReturnValue(Number.POSITIVE_INFINITY)
		mocks.contextSafetyMargin.mockReturnValue(1)
		mocks.boundedSummaryMaxTokens.mockImplementation((configured: number) => configured)
		mocks.generateChatTitle.mockResolvedValue("Generated title")
		mocks.releaseMcpLease.mockResolvedValue(undefined)
		mocks.prepareChatExecutionContext.mockResolvedValue({
			settings: { defaultModel: "model", contextSize: 0 },
			modelContextWindow: 262_144,
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpLease: { release: mocks.releaseMcpLease },
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			toolExposure: { visibleTools: () => [], execute: vi.fn(), isDiscoveryTool: () => false },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn.mockResolvedValue({
			emittedContent: "hello",
			assistantContent: "hello",
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [],
		})
		// Queue helpers operate on the fake run's real steeringQueue so tests can
		// enqueue mid-flight exactly like the steer route does.
		mocks.drainSteeringQueue.mockImplementation((run: ChatRun) =>
			run.steeringQueue.splice(0, run.steeringQueue.length),
		)
		mocks.enqueueSteer.mockImplementation((run: ChatRun, message: SteeredMessage) => {
			run.steeringQueue.push(message)
		})
		mocks.splitAssistantMessage.mockReturnValue(10)
		mocks.messageParamText.mockImplementation((message: { content?: unknown }) =>
			typeof message.content === "string" ? message.content : "",
		)
		// Project steer content to a plain user wire message carrying its text.
		mocks.toWireMessages.mockImplementation((message: { role: string; content: unknown }) => {
			const parts = (message.content as { parts?: { type: string; text?: string }[] }).parts ?? []
			const text = parts
				.filter((part) => part.type === "text")
				.map((part) => part.text ?? "")
				.join(" ")
			return Promise.resolve([{ role: "user", content: text }])
		})
	})

	it("carries the selected effort into every assistant step", async () => {
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({ ...context, effectiveReasoningEffort: "medium" })
		const { executeChatRun } = await import("./execution")
		await executeChatRun(fakeRun(), { messages: [{ role: "user", content: "Hello" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: "medium" }))
	})

	it(" visible progress plus async ack stops the actual chat loop before follow-on work", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "I'll generate the image, then update the status.",
			assistantContent: "I'll generate the image, then update the status.",
			hasVisibleContent: true,
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [{ id: "image-1", function: { name: "generate_image", arguments: "{}" } }],
		})
		const ack = [{ role: "tool", tool_call_id: "image-1", content: "Tool job accepted" }]
		Object.assign(ack, { asyncOnly: true })
		mocks.executeToolCalls.mockResolvedValueOnce(ack)
		await executeChatRun(run, { messages: [{ role: "user", content: "Generate an image and update your status" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.executeToolCalls).toHaveBeenCalledOnce()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it.each([false, true])("supplies the accepted job result even with preflight compaction (%s)", async (compact) => {
		const { executeChatRun } = await import("./execution")
		const db = new Database(":memory:")
		try {
			const store = new ToolJobStore(db)
			const job = store.create({
				name: "himalaya_message_send",
				args: {},
				callId: "send",
				mode: "wait",
				owner: { userId: currentUserId(), sessionId: "chat", runId: "original", workspace: "/tmp" },
				resources: [],
				dependencies: [],
			})
			store.finish(job.id, "succeeded", { ok: true, text: "Email already sent" })
			mocks.getSessionsHandle.mockReturnValue({ db })
			const run = { ...fakeRun(), sessionId: "chat" }
			if (compact) {
				mocks.compactionThreshold.mockReturnValue(100)
				mocks.estimateRequestTokens.mockReturnValueOnce(200).mockReturnValue(0)
				mocks.compactStoredConversation.mockResolvedValueOnce({
					wireMessages: [{ role: "assistant", content: "Compacted history" }],
					summaryContent: "Summary",
					summaryMode: "semantic",
					sourceMessageIds: [1],
					retainedMessageIds: [],
				})
			}
			await executeChatRun(run, { sessionId: "chat", messages: [], resumeJobIds: [job.id] })
			if (compact) expect(mocks.compactStoredConversation).toHaveBeenCalledOnce()
			const input = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
			expect(input.messages).toContainEqual(
				expect.objectContaining({
					role: "assistant",
					content: expect.stringContaining("Email already sent") as unknown,
				}),
			)
			expect(mocks.executeToolCalls).not.toHaveBeenCalled()
			expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		} finally {
			db.close()
		}
	})

	it("starts ordinary chat work", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()

		await executeChatRun(run, {
			messages: [{ role: "user", content: "hello" }],
		})

		expect(mocks.beginAgentWork).toHaveBeenCalledWith("chat", "chat-run-1")
		expect(mocks.releaseMcpLease).toHaveBeenCalledOnce()
	})

	it("emits the latest user message to the activity stream", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()

		await executeChatRun(run, {
			messages: [
				{ role: "user", content: "old question" },
				{ role: "assistant", content: "old answer" },
				{
					role: "user",
					content: {
						version: 1,
						parts: [
							{ type: "text", text: "what do you see?" },
							{ type: "image", assetId: "asset-1", mimeType: "image/png", filename: "screen.png" },
						],
					},
				},
			],
		})

		expect(mocks.emitChatActivity).toHaveBeenCalledWith(run, "chat.user.message", {
			text: "what do you see?\n[Image: screen.png]",
			messageCount: 3,
		})
		const activityTypes = mocks.emitChatActivity.mock.calls.map((call) => call[1] as string)
		expect(activityTypes.indexOf("chat.user.message")).toBeLessThan(activityTypes.indexOf("chat.started"))
	})

	it("streams structured tool blocks in exact execution order", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const toolCall = {
			id: "tool-1",
			function: { name: "run_shell", arguments: '{"cmd":"date"}' },
		}
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "",
				assistantContent: "",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [toolCall],
			})
			.mockResolvedValueOnce({
				emittedContent: "done",
				assistantContent: "done",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockImplementationOnce((input: ExecuteToolCallsInput) => {
			input.onParts?.([{ type: "tool_call", id: "tool-1", name: "run_shell", args: '{"cmd":"date"}' }])
			input.onParts?.([{ type: "tool_result", id: "tool-1", name: "run_shell", result: "ok" }])
			return Promise.resolve([{ role: "tool", tool_call_id: "tool-1", content: "ok" }])
		})

		await executeChatRun(run, {
			messages: [{ role: "user", content: "hello" }],
		})

		expect(mocks.executeToolCalls).toHaveBeenCalledWith(
			expect.objectContaining({
				onParts: expect.any(Function) as unknown,
			}),
		)
		expect(mocks.emitRunParts.mock.calls.map((call) => (call[1] as { type: string }[])[0].type)).toEqual([
			"tool_call",
			"tool_result",
		])
	})

	it("lets the model finish normally after setting status, without treating status as terminal", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const statusCall = {
			id: "status-1",
			function: { name: "set_status", arguments: '{"text":"Ready"}' },
		}
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "Here is my answer.",
			assistantContent: "Here is my answer.",
			hasVisibleContent: true,
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [statusCall],
		})
		mocks.executeToolCalls.mockResolvedValueOnce([
			{ role: "tool", tool_call_id: "status-1", content: "Status set" },
		])

		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })

		expect(mocks.executeToolCalls).toHaveBeenCalledOnce()
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("continues after a failed wait status call even when a visible reply preceded it", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "Ready.",
			assistantContent: "Ready.",
			hasVisibleContent: true,
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [{ id: "status-failed", function: { name: "set_status", arguments: "{}" } }],
		})
		mocks.executeToolCalls.mockResolvedValueOnce([
			{ role: "tool", tool_call_id: "status-failed", content: "Error: status write failed" },
		])
		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
	})

	it("continues after a status call when Clara has only been thinking", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const statusCall = {
			id: "status-1",
			function: { name: "set_status", arguments: '{"text":"Working"}' },
		}
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "<think>planning</think>",
				assistantContent: "planning",
				hasVisibleContent: false,
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [statusCall],
			})
			.mockResolvedValueOnce({
				emittedContent: "Here is my answer.",
				assistantContent: "Here is my answer.",
				hasVisibleContent: true,
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockResolvedValueOnce([
			{ role: "tool", tool_call_id: "status-1", content: "Status set" },
		])

		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("continues after a completed status turn when a real steer is waiting", async () => {
		const { executeChatRun } = await import("./execution")
		const run = { ...fakeRun(), sessionId: "session-1", assistantMessageId: 5, rootAssistantMessageId: 5 }
		const statusCall = {
			id: "status-1",
			function: { name: "set_status", arguments: '{"text":"Ready"}' },
		}
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "Here is my answer.",
				assistantContent: "Here is my answer.",
				hasVisibleContent: true,
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [statusCall],
			})
			.mockResolvedValueOnce({
				emittedContent: "Reply to the steer.",
				assistantContent: "Reply to the steer.",
				hasVisibleContent: true,
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockImplementationOnce(() => {
			run.steeringQueue.push({
				messageId: 77,
				content: { version: 1, parts: [{ type: "text", text: "one more thing" }] },
			})
			return Promise.resolve([{ role: "tool", tool_call_id: "status-1", content: "Status set" }])
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		const secondCall = mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput
		expect(secondCall.messages).toContainEqual({ role: "user", content: "one more thing" })
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("uses newly revealed definitions on the next inference request", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const discoveryTool = { type: "function", function: { name: "capability_tool_reveal" } }
		const revealedTool = { type: "function", function: { name: "mcp__search__web_search" } }
		let revealed = false
		const toolExposure = {
			execute: vi.fn(),
			visibleTools: vi.fn(() => (revealed ? [discoveryTool, revealedTool] : [discoveryTool])),
			completeStep: vi.fn(),
		}
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 0 },
			modelContextWindow: 262_144,
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			toolExposure,
			tools: [discoveryTool],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "",
				assistantContent: "",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [{ id: "reveal-1", function: { name: "capability_tool_reveal", arguments: "{}" } }],
			})
			.mockResolvedValueOnce({
				emittedContent: "done",
				assistantContent: "done",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockImplementationOnce(() => {
			expect(toolExposure.completeStep).toHaveBeenCalledWith(["capability_tool_reveal"])
			revealed = true
			return Promise.resolve([{ role: "tool", tool_call_id: "reveal-1", content: "Tool revealed" }])
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "search" }] })

		expect((mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).tools).toEqual([discoveryTool])
		expect((mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput).tools).toEqual([
			discoveryTool,
			revealedTool,
		])
		expect(mocks.executeToolCalls).toHaveBeenCalledWith(expect.objectContaining({ toolExposure }))
		expect(toolExposure.completeStep.mock.calls).toEqual([[["capability_tool_reveal"]], [[]]])
	})

	it("refreshes common MCP tools that connected after the initial context snapshot", async () => {
		const { executeChatRun } = await import("./execution")
		const search = { type: "function", function: { name: "tool_search" } }
		const common = { type: "function", function: { name: "mcp__search__web_search" } }
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			tools: [search],
			toolExposure: { ...context.toolExposure, visibleTools: () => [search, common] },
		})
		await executeChatRun(fakeRun(), { messages: [{ role: "user", content: "search" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect((mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).tools).toEqual([search, common])
	})

	it("rechecks the tool budget when a common MCP connects during preflight", async () => {
		const { executeChatRun } = await import("./execution")
		const search = { type: "function", function: { name: "tool_search" } }
		const common = { type: "function", function: { name: "mcp__search__web_search" } }
		const visibleTools = vi.fn().mockReturnValueOnce([search]).mockReturnValue([search, common])
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			tools: [search],
			toolExposure: { ...context.toolExposure, visibleTools },
		})
		await executeChatRun(fakeRun(), { messages: [{ role: "user", content: "search" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect((mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).tools).toEqual([search, common])
		expect(mocks.estimateRequestSafetyTokens).toHaveBeenCalledWith(expect.any(Array), [search, common])
	})

	it("adds a pre-turn tool-intent notice when the user request matches configured phrases", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
				llmBaseUrl: "http://localhost:8080/v1",
				llmApiKey: "local",
				defaultModel: "model",
				contextSize: 0,
				toolIntentGuard: {
					enabled: true,
					preTurnPhrases: ["check", "logs"],
					postTurnPhrases: [],
				},
			},
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "please check the logs" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "I need a tool for that.",
			assistantContent: "I need a tool for that.",
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [],
		})

		await executeChatRun(run, {
			messages: [{ role: "user", content: "please check the logs" }],
		})

		const firstCall = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
		expect(firstCall.messages).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: expect.stringContaining("Matched trigger phrase(s): check, logs") as unknown,
			}),
		)
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(run, "tool_intent_guard.pre_turn", {
			matches: ["check", "logs"],
		})
	})

	it.each([
		"<think>I'll read it as the daily total.</think>That is how I interpret your message.",
		'<think>The notice matched "I\'ll read" and "I\'ll write".</think>No external action is needed.',
		"First point.<think>I'll read this as a preference.</think>Second point.<think>I'll write a concise answer.</think>Final point.",
		"<think>I'll read this as a preference.</think>",
		"The answer is above.<think>I'll write a shorter explanation",
		"<THINK>I'll read it as a preference.</THINK>No external action is needed.",
	])("does not correct tool-intent phrases confined to reasoning (%s)", async (assistantContent) => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
				defaultModel: "model",
				contextSize: 0,
				toolIntentGuard: {
					enabled: true,
					preTurnPhrases: [],
					postTurnPhrases: ["I'll read", "I'll write"],
				},
			},
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "hello" }],
			client: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: assistantContent,
			assistantContent,
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [],
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect(mocks.executeToolCalls).not.toHaveBeenCalled()
		expect(mocks.emitChatActivity).not.toHaveBeenCalledWith(run, "tool_intent_guard.post_turn", expect.anything())
		expect(mocks.emitRunError).not.toHaveBeenCalled()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("forces a corrective continuation when the visible response claims an action without tool calls", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
				defaultModel: "model",
				contextSize: 0,
				toolIntentGuard: {
					enabled: true,
					preTurnPhrases: [],
					postTurnPhrases: ["I'll check"],
				},
			},
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "hello" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "<think>Considering the request.</think>I'll check that now.",
				assistantContent: "<think>Considering the request.</think>I'll check that now.",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
			.mockResolvedValueOnce({
				emittedContent: "I cannot check it without a tool.",
				assistantContent: "I cannot check it without a tool.",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})

		await executeChatRun(run, {
			messages: [{ role: "user", content: "hello" }],
		})

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		const secondCall = mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput
		expect(secondCall.messages).toContainEqual(
			expect.objectContaining({
				role: "user",
				content: expect.stringContaining("no tool call was emitted") as unknown,
			}),
		)
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(run, "tool_intent_guard.post_turn", {
			requestIndex: 1,
			matches: ["I'll check"],
			correction: 1,
		})
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("does not force a corrective continuation after a tool has already run", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const toolCall = {
			id: "tool-1",
			function: { name: "read_file", arguments: '{"path":"notes.md"}' },
		}
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
				defaultModel: "model",
				contextSize: 0,
				toolIntentGuard: {
					enabled: true,
					preTurnPhrases: [],
					postTurnPhrases: ["I found"],
				},
			},
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "read notes" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "",
				assistantContent: "",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [toolCall],
			})
			.mockResolvedValueOnce({
				emittedContent: "I found the notes.",
				assistantContent: "I found the notes.",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockResolvedValueOnce([{ role: "tool", tool_call_id: "tool-1", content: "notes" }])

		await executeChatRun(run, {
			messages: [{ role: "user", content: "read notes" }],
		})

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.emitChatActivity).not.toHaveBeenCalledWith(run, "tool_intent_guard.post_turn", expect.anything())
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("does not move a consumed tool-intent notice after tool results during compaction", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const toolCall = {
			id: "tool-1",
			function: { name: "read_file", arguments: '{"path":"notes.md"}' },
		}
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
				defaultModel: "model",
				contextSize: 0,
				contextCompaction: { enabled: true, reservePercent: 25, keepRecentTokens: 16, summaryMaxTokens: 8 },
				toolIntentGuard: { enabled: true, preTurnPhrases: ["read"], postTurnPhrases: [] },
			},
			modelContextWindow: 1_000,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "read notes" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(1_000)
		mocks.compactionThreshold.mockReturnValue(100)
		mocks.estimateRequestTokens.mockReturnValueOnce(0).mockReturnValueOnce(200).mockReturnValue(0)
		mocks.compactConversation.mockResolvedValueOnce([
			{ role: "user", content: "summary marker" },
			{ role: "assistant", content: "summary including completed tool work" },
		])
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "",
				assistantContent: "",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [toolCall],
			})
			.mockResolvedValueOnce({
				emittedContent: "done",
				assistantContent: "done",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockResolvedValueOnce([{ role: "tool", tool_call_id: "tool-1", content: "notes" }])

		await executeChatRun(run, { messages: [{ role: "user", content: "read notes" }] })

		const secondRequest = mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput
		expect(secondRequest.messages).not.toContainEqual(
			expect.objectContaining({ content: expect.stringContaining("AUTOMATED CLARA NOTICE") as unknown }),
		)
	})

	it("checks the current prompt before each tool-loop provider request", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const toolCall = { id: "tool-1", function: { name: "read_file", arguments: '{"path":"notes.md"}' } }
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
				defaultModel: "model",
				contextSize: 0,
				contextCompaction: { enabled: true, reservePercent: 20, keepRecentTokens: 16, summaryMaxTokens: 8 },
				toolIntentGuard: { enabled: false },
			},
			modelContextWindow: 1_000,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "read notes" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(1_000)
		mocks.compactionThreshold.mockReturnValue(800)
		mocks.estimateRequestTokens.mockReturnValueOnce(0).mockReturnValueOnce(900).mockReturnValue(100)
		mocks.compactConversation.mockResolvedValueOnce([
			{ role: "user", content: "summary marker" },
			{ role: "assistant", content: "summary" },
			{ role: "user", content: "read notes" },
		])
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "",
				assistantContent: "",
				lastUsageTokens: 900,
				tokenSeq: 0,
				toolCalls: [toolCall],
			})
			.mockResolvedValueOnce({
				emittedContent: "done",
				assistantContent: "done",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockResolvedValueOnce([{ role: "tool", tool_call_id: "tool-1", content: "notes" }])

		await executeChatRun(run, { messages: [{ role: "user", content: "read notes" }] })

		expect(mocks.compactConversation).toHaveBeenCalledTimes(1)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("does not retry a context error after response text has already streamed", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.streamAssistantTurn.mockImplementationOnce((input: AssistantTurnInput) => {
			input.run.streamEvents.push({ type: "text", text: "partial response" })
			return Promise.reject(new Error("maximum context length is 8192 tokens"))
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect(mocks.compactConversation).not.toHaveBeenCalled()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "error", "maximum context length is 8192 tokens")
	})
})

describe("chat execution steering", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.beginAgentWork.mockReturnValue(mocks.finishAgentWork)
		mocks.prepareChatExecutionContext.mockResolvedValue({
			settings: { defaultModel: "model", contextSize: 0 },
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn.mockResolvedValue({
			emittedContent: "steered reply",
			assistantContent: "steered reply",
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [],
		})
		mocks.drainSteeringQueue.mockImplementation((run: ChatRun) =>
			run.steeringQueue.splice(0, run.steeringQueue.length),
		)
		mocks.enqueueSteer.mockImplementation((run: ChatRun, message: SteeredMessage) => {
			run.steeringQueue.push(message)
		})
		mocks.splitAssistantMessage.mockReturnValue(10)
		mocks.toWireMessages.mockImplementation((message: { role: string; content: unknown }) => {
			const parts = (message.content as { parts?: { type: string; text?: string }[] }).parts ?? []
			const text = parts
				.filter((part) => part.type === "text")
				.map((part) => part.text ?? "")
				.join(" ")
			return Promise.resolve([{ role: "user", content: text }])
		})
	})

	function persistentRun(): ChatRun {
		return { ...fakeRun(), sessionId: "session-1", assistantMessageId: 5, rootAssistantMessageId: 5 }
	}

	function steerContent(text: string) {
		return { version: 1, parts: [{ type: "text", text }] }
	}

	it("injects a steer queued mid-tool at the next step boundary", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		const toolCall = { id: "tool-1", function: { name: "run_shell", arguments: '{"cmd":"ls"}' } }
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "",
			assistantContent: "",
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [toolCall],
		})
		mocks.executeToolCalls.mockImplementationOnce(() => {
			mocks.enqueueSteer(run, { messageId: 77, content: steerContent("no, check the other folder") })
			return Promise.resolve([{ role: "tool", tool_call_id: "tool-1", content: "ok" }])
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "list files" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		const secondCall = mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput
		const steerIndex = secondCall.messages.findIndex(
			(message) => message.role === "user" && message.content === "no, check the other folder",
		)
		expect(steerIndex).toBeGreaterThan(0)
		expect(secondCall.messages[steerIndex - 1]).toMatchObject({ role: "tool", tool_call_id: "tool-1" })
		expect(mocks.splitAssistantMessage).toHaveBeenCalledTimes(1)
		expect(mocks.emitRunSteer).toHaveBeenCalledWith(run, [77], 10)
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(run, "chat.steer", {
			deliveredIds: [77],
			requestIndex: 2,
		})
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("injects a steer queued before the first turn", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.enqueueSteer(run, { messageId: 7, content: steerContent("start with the API instead") })

		await executeChatRun(run, { messages: [{ role: "user", content: "do the thing" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(1)
		const firstCall = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
		expect(firstCall.messages).toContainEqual({ role: "user", content: "start with the API instead" })
		expect(mocks.splitAssistantMessage).toHaveBeenCalledTimes(1)
		expect(mocks.emitRunSteer).toHaveBeenCalledWith(run, [7], 10)
		expect(mocks.generateChatTitle).toHaveBeenCalledWith({
			store: { id: "user-store" },
			sessionId: "session-1",
			client: {},
			model: "model",
		})
	})

	it("honors a steer that arrives while the final turn is streaming", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.streamAssistantTurn.mockImplementationOnce(() => {
			mocks.enqueueSteer(run, { messageId: 9, content: steerContent("also add a summary") })
			return Promise.resolve({
				emittedContent: "final answer",
				assistantContent: "final answer",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "do the thing" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		const secondCall = mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput
		expect(secondCall.messages).toContainEqual({ role: "user", content: "also add a summary" })
		// The continuation call must also see the pre-steer assistant text — Clara
		// should not generate a continuation blind to what she just wrote.
		const steerIndex = secondCall.messages.findIndex(
			(message) => message.role === "user" && message.content === "also add a summary",
		)
		expect(secondCall.messages[steerIndex - 1]).toMatchObject({ role: "assistant", content: "final answer" })
		expect(mocks.splitAssistantMessage).toHaveBeenCalledTimes(1)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("does not replace a persistent transcript after the final response has streamed", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 1_000 },
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(1_000)
		mocks.compactionThreshold.mockReturnValue(800)
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "final answer",
			assistantContent: "final answer",
			lastUsageTokens: 900,
			tokenSeq: 0,
			toolCalls: [],
		})
		await executeChatRun(run, { messages: [{ role: "user", content: "do the thing" }] })

		expect(mocks.compactStoredConversation).not.toHaveBeenCalled()
		expect(mocks.replaceChatMessages).not.toHaveBeenCalled()
		expect(mocks.emitRunCompact).not.toHaveBeenCalled()
		expect(run.acceptingSteers).toBe(false)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		expect(mocks.queueBackgroundContextCompaction).toHaveBeenCalledWith({
			sessionId: "session-1",
			client: {},
			summaryModel: "model",
			wireModel: "model",
			contextWindow: 1_000,
			activeContextWindow: 1_000,
			summaryMaxTokens: 8_000,
		})
	})

	it("compacts only conversation messages for an ephemeral run", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const conversation = [{ role: "user" as const, content: "latest request" }]
		const compacted = [
			{ role: "user" as const, content: "summary marker" },
			{ role: "assistant" as const, content: "summary" },
		]
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 10_000, toolIntentGuard: { enabled: false } },
			modelContextWindow: 10_000,
			effectiveTemperature: undefined,
			cleanMessages: conversation,
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [{ role: "system", content: "system" }],
		})
		mocks.resolveEffectiveContextWindow.mockImplementation(
			(configured: number | undefined, discovered: number | undefined) =>
				configured && configured > 0 ? configured : discovered,
		)
		mocks.compactionThreshold.mockReturnValue(7_500)
		mocks.estimateRequestTokens.mockReturnValueOnce(8_000).mockReturnValue(100)
		let completeCompaction!: () => void
		mocks.compactConversation.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					completeCompaction = () => resolve(compacted)
				}),
		)

		const execution = executeChatRun(run, { messages: conversation })
		await vi.waitFor(() => expect(run.phase).toBe("compacting"))
		expect(mocks.streamAssistantTurn).not.toHaveBeenCalled()
		completeCompaction()
		await execution
		expect(run.phase).toBe("responding")

		expect(mocks.compactConversation.mock.calls[0][2]).toEqual(conversation)
		const request = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
		expect(request.messages).toEqual([
			{ role: "system", content: `system\n\n${TOOL_RECOVERY_INSTRUCTIONS}` },
			...compacted,
		])
	})

	it("commits a durable summary without replacing or reanchoring raw history", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
				llmBaseUrl: "http://localhost:8080/v1",
				llmApiKey: "local",
				defaultModel: "model",
				contextSize: 0,
				contextCompaction: {
					enabled: true,
					model: "summary-model",
					reservePercent: 25,
					keepRecentTokens: 16,
					summaryMaxTokens: 8,
				},
				toolIntentGuard: { enabled: false },
			},
			modelContextWindow: 10_000,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "latest request" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [{ role: "system", content: "system" }],
		})
		mocks.resolveEffectiveContextWindow.mockImplementation(
			(configured: number | undefined, discovered: number | undefined) =>
				configured && configured > 0 ? configured : discovered,
		)
		mocks.compactionThreshold.mockReturnValue(7_500)
		mocks.estimateRequestTokens.mockReturnValueOnce(8_000).mockReturnValue(100)
		const compacted = [
			{ role: "user" as const, content: "summary marker" },
			{ role: "assistant" as const, content: "summary" },
			{ role: "user" as const, content: "latest request" },
		]
		const duringCompaction = {
			messageId: 77,
			content: { version: 1 as const, parts: [{ type: "text" as const, text: "steered during compaction" }] },
		}
		const storedMessages = [
			{ id: 11, role: "user", content: "old" },
			{ id: 12, role: "assistant", content: "answer" },
			{ id: 13, role: "user", content: "latest request" },
		]
		mocks.loadActiveContext.mockReturnValue(storedMessages)
		mocks.loadActiveContextSnapshot.mockReturnValue({
			snapshotId: null,
			highWaterMessageId: null,
			messages: storedMessages,
		})
		mocks.compactStoredConversation.mockImplementationOnce(() => {
			run.steeringQueue.push(duringCompaction)
			return Promise.resolve({
				storedMessages: compacted,
				wireMessages: compacted,
				summaryContent: "summary",
				summaryMode: "semantic",
				sourceMessageIds: [11, 12],
				retainedMessageIds: [13],
			})
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "latest request" }] })

		expect(mocks.compactStoredConversation).toHaveBeenCalledBefore(mocks.streamAssistantTurn)
		expect(mocks.recoverBoundedContext).not.toHaveBeenCalled()
		expect(mocks.activateContextSummary).toHaveBeenCalledWith({
			sessionId: "session-1",
			expectedSnapshotId: null,
			expectedMessages: [
				{ id: 11, kind: undefined, role: "user", content: "old" },
				{ id: 12, kind: undefined, role: "assistant", content: "answer" },
				{ id: 13, kind: undefined, role: "user", content: "latest request" },
			],
			content: "summary",
			sourceMessageIds: [11, 12],
			retainedMessageIds: [13, 77],
			mode: "semantic",
			model: "summary-model",
		})
		expect(mocks.compactStoredConversation.mock.calls[0][1]).toBe("summary-model")
		expect(mocks.fetchModelContextWindow).toHaveBeenCalledWith(
			expect.any(String),
			expect.any(String),
			"summary-model",
			run.abort.signal,
		)
		expect(mocks.compactStoredConversation.mock.calls[0][4]).toMatchObject({ contextWindow: 8_000 })
		expect(mocks.reanchorAssistantMessage).not.toHaveBeenCalled()
		expect(mocks.splitAssistantMessage).toHaveBeenCalledWith(run)
		expect(mocks.emitRunSteer).toHaveBeenCalledWith(run, [77], 10)
		const request = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
		expect(request.messages).toEqual([
			{ role: "system", content: expect.stringContaining(`system\n\n${TOOL_RECOVERY_INSTRUCTIONS}`) as string },
			...compacted,
			{ role: "user", content: "steered during compaction" },
		])
	})

	it("uses a bounded request only after semantic compaction fails and keeps the tool loop functional", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		const latest = { role: "user" as const, content: "Continue the task" }
		const system = { role: "system" as const, content: "Keep the instructions" }
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 10_000, toolIntentGuard: { enabled: false } },
			cleanMessages: [
				{ role: "user", content: "Old context" },
				{ role: "assistant", content: "Old answer" },
				latest,
			],
			client: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [system],
		})
		mocks.compactionThreshold.mockReturnValue(7_500)
		mocks.estimateRequestTokens.mockReturnValueOnce(8_000).mockReturnValue(100)
		mocks.estimateRequestSafetyTokens.mockReturnValueOnce(9_900).mockReturnValue(100)
		mocks.compactStoredConversation.mockRejectedValueOnce(new Error("summary service unavailable"))
		mocks.recoverBoundedContext.mockReturnValueOnce({
			messages: [system, latest],
			safetyTokens: 100,
			omittedMessages: 2,
			reducedMessages: 0,
		})
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			assistantContent: "Checking the file",
			emittedContent: "Checking the file",
			tokenSeq: 0,
			toolCalls: [{ index: 0, id: "once", type: "function", function: { name: "read_file", arguments: "{}" } }],
		})
		mocks.executeToolCalls.mockResolvedValueOnce([{ role: "tool", tool_call_id: "once", content: "File contents" }])

		await executeChatRun(run, { messages: [latest] })

		expect(mocks.compactStoredConversation).toHaveBeenCalledBefore(mocks.recoverBoundedContext)
		expect(mocks.compactStoredConversation).toHaveBeenCalledOnce()
		expect(mocks.recoverBoundedContext).toHaveBeenCalledWith(
			expect.any(Array),
			expect.objectContaining({ protectedMessages: [latest] }),
		)
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		const firstRequest = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
		expect(firstRequest.messages.slice(0, 2)).toEqual([system, latest])
		expect(firstRequest.messages).not.toContainEqual({
			role: "user",
			content: "Old context",
		})
		expect(mocks.executeToolCalls).toHaveBeenCalledOnce()
		expect(mocks.activateContextSummary).not.toHaveBeenCalled()
		expect(mocks.replaceChatMessages).not.toHaveBeenCalled()
		expect(mocks.emitRunNotice).toHaveBeenCalledOnce()
		expect(mocks.emitRunError).not.toHaveBeenCalled()
		expect(mocks.recordContextDiagnostic).toHaveBeenCalledWith(
			"automatic.failed",
			expect.objectContaining({ error: "summary service unavailable" }),
		)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("does not recover or dispatch a model call after the user cancels compaction", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.compactionThreshold.mockReturnValue(7_500)
		mocks.estimateRequestTokens.mockReturnValueOnce(8_000)
		mocks.compactStoredConversation.mockImplementationOnce(() => {
			run.abort.abort()
			throw new Error("cancelled")
		})
		await executeChatRun(run, { messages: [{ role: "user", content: "Latest request" }] })
		expect(mocks.recoverBoundedContext).not.toHaveBeenCalled()
		expect(mocks.streamAssistantTurn).not.toHaveBeenCalled()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "cancelled")
	})

	it("continues without a destructive commit when persistent compaction has no stable source IDs", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 0 },
			modelContextWindow: 10_000,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "oversized request" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(10_000)
		mocks.compactionThreshold.mockReturnValue(7_500)
		mocks.contextSafetyMargin.mockReturnValue(512)
		mocks.estimateRequestTokens.mockReturnValueOnce(9_900).mockReturnValue(100)
		mocks.estimateRequestSafetyTokens.mockReturnValueOnce(9_900).mockReturnValue(100)
		mocks.compactStoredConversation.mockResolvedValueOnce({
			storedMessages: [],
			wireMessages: [{ role: "assistant", content: "summary" }],
			summaryContent: "summary",
			sourceMessageIds: [],
			retainedMessageIds: [],
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "oversized request" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect(mocks.emitRunCompact).not.toHaveBeenCalled()
		expect(mocks.recoverBoundedContext).toHaveBeenCalledOnce()
		expect(mocks.emitRunError).not.toHaveBeenCalled()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("falls back when every compacted candidate exceeds the safety limit", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 0 },
			modelContextWindow: 10_000,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "oversized request" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(10_000)
		mocks.compactionThreshold.mockReturnValue(7_500)
		mocks.contextSafetyMargin.mockReturnValue(512)
		mocks.estimateRequestTokens.mockReturnValue(9_900)
		mocks.estimateRequestSafetyTokens.mockReturnValue(9_900)
		mocks.compactStoredConversation.mockResolvedValue({
			storedMessages: [{ role: "user", content: "still too large" }],
			wireMessages: [{ role: "user", content: "still too large" }],
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "oversized request" }] })

		expect(mocks.emitRunCompact).not.toHaveBeenCalled()
		expect(mocks.recoverBoundedContext).toHaveBeenCalledOnce()
		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("uses emergency recovery at the limit even when automatic summarization is disabled", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 0, contextCompaction: { enabled: false } },
			modelContextWindow: 10_000,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "oversized request" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(10_000)
		mocks.contextSafetyMargin.mockReturnValue(512)
		mocks.estimateRequestTokens.mockReturnValue(9_900)
		mocks.estimateRequestSafetyTokens.mockReturnValue(9_900)

		await executeChatRun(run, { messages: [{ role: "user", content: "oversized request" }] })

		expect(mocks.compactStoredConversation).not.toHaveBeenCalled()
		expect(mocks.recoverBoundedContext).toHaveBeenCalledOnce()
		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect(mocks.emitRunError).not.toHaveBeenCalled()
	})

	it("uses a conservative planning window instead of refusing unknown provider metadata", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "generic-model", contextSize: 0 },
			modelContextWindow: undefined,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "hello" }],
			client: {},
			mcpLease: { release: mocks.releaseMcpLease },
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			toolExposure: { visibleTools: () => [], execute: vi.fn(), isDiscoveryTool: () => false },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(undefined)
		mocks.estimateRequestTokens.mockReturnValue(10)
		mocks.estimateRequestSafetyTokens.mockReturnValue(10)
		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })
		expect(mocks.contextSafetyMargin).toHaveBeenCalledWith(16_384)
		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
	})

	it("learns from a provider context rejection, compacts, and retries the same turn", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		const storedMessages = [
			{ id: 11, kind: "raw" as const, role: "user", content: "old request" },
			{ id: 12, kind: "raw" as const, role: "assistant", content: "old answer" },
			{ id: 13, kind: "raw" as const, role: "user", content: "latest request" },
		]
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "generic-model", contextSize: 0 },
			modelContextWindow: undefined,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "latest request" }],
			client: {},
			mcpLease: { release: mocks.releaseMcpLease },
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			toolExposure: { visibleTools: () => [], execute: vi.fn(), isDiscoveryTool: () => false },
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.loadActiveContextSnapshot.mockReturnValue({
			snapshotId: null,
			highWaterMessageId: null,
			messages: storedMessages,
		})
		mocks.compactStoredConversation.mockResolvedValueOnce({
			storedMessages: [],
			wireMessages: [
				{ role: "user", content: "summary marker" },
				{ role: "assistant", content: "small summary" },
				{ role: "user", content: "latest request" },
			],
			summaryContent: "small summary",
			summaryMode: "semantic",
			sourceMessageIds: [11, 12],
			retainedMessageIds: [13],
		})
		mocks.streamAssistantTurn.mockRejectedValueOnce(new Error("maximum context length is 8192 tokens"))

		await executeChatRun(run, { messages: [{ role: "user", content: "latest request" }] })

		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect((mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).contextWindow).toBe(16_384)
		expect((mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput).contextWindow).toBe(8_192)
		expect(mocks.compactStoredConversation).toHaveBeenCalledOnce()
		expect(mocks.activateContextSummary).toHaveBeenCalledWith(
			expect.objectContaining({ sourceMessageIds: [11, 12], retainedMessageIds: [13] }),
		)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})

	it("recovers the same request when the provider rejects context and the subsequent compaction fails", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		const latest = { role: "user" as const, content: "Keep working" }
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 16_384, toolIntentGuard: { enabled: false } },
			cleanMessages: [latest],
			client: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn.mockRejectedValueOnce(new Error("maximum context length is 8192 tokens"))
		mocks.compactStoredConversation.mockRejectedValueOnce(new Error("compaction failed"))
		await executeChatRun(run, { messages: [latest] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.compactStoredConversation).toHaveBeenCalledBefore(mocks.recoverBoundedContext)
		expect(mocks.recoverBoundedContext).toHaveBeenCalledWith(
			[latest],
			expect.objectContaining({ contextWindow: 8_192 }),
		)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
	async function savedGoalRun() {
		const { createSessionsDb } = await vi.importActual<typeof import("../core/user-db")>("../core/user-db")
		const { GoalStore } = await vi.importActual<typeof import("./goals")>("./goals")
		const handle = createSessionsDb(":memory:")
		handle.stmts.insertSession.run("goal-chat", "Goal chat", 1, 1, null)
		mocks.getSessionsHandle.mockReturnValue(handle)
		const store = new GoalStore(handle.db)
		mocks.goalStore = store
		const goal = store.create("goal-chat", "Create a verified story", "Deliver the completed story manifest")
		const run = { ...fakeRun(), sessionId: "goal-chat" }
		return {
			handle,
			store,
			goal,
			run,
			close: () => {
				mocks.goalStore = null
				handle.db.close()
			},
		}
	}
	function goalTurn(name?: string, content = "Working on it") {
		return {
			emittedContent: content,
			assistantContent: content,
			hasVisibleContent: true,
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: name ? [{ id: `call-${name}`, function: { name, arguments: "{}" } }] : [],
		}
	}
	it("continues through a visible status update and completes only after verified work", async () => {
		const state = await savedGoalRun()
		try {
			mocks.streamAssistantTurn
				.mockResolvedValueOnce(goalTurn("set_status"))
				.mockResolvedValueOnce(goalTurn("generate_image"))
				.mockResolvedValueOnce(goalTurn("goal_complete"))
				.mockResolvedValueOnce(goalTurn(undefined, "Here is the verified story"))
			mocks.executeToolCalls.mockImplementation((input: ExecuteToolCallsInput) => {
				const name = input.toolCalls[0].function!.name!
				if (name === "generate_image")
					state.store.update("goal-chat", state.goal.id, { progress: "Story generated and checked" })
				if (name === "goal_complete") state.store.complete("goal-chat", state.goal.id, "Verified story.json")
				return Promise.resolve([{ role: "tool", tool_call_id: input.toolCalls[0].id, content: "ok" }])
			})
			const { executeChatRun } = await import("./execution")
			await executeChatRun(state.run, { messages: [] })
			expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(4)
			expect(state.store.get("goal-chat")?.status).toBe("completed")
			const requests = mocks.streamAssistantTurn.mock.calls.map(([value]) =>
				(value as AssistantTurnInput).messages.filter(
					(message) =>
						message.role === "system" &&
						typeof message.content === "string" &&
						message.content.includes("Create a verified story"),
				),
			)
			expect(requests.map((messages) => messages.length)).toEqual([1, 1, 1, 0])
			expect(JSON.stringify(requests[2])).toContain("Story generated and checked")
		} finally {
			state.close()
		}
	})
	it("gives one corrective continuation then blocks a model that only repeats progress", async () => {
		const state = await savedGoalRun()
		try {
			mocks.streamAssistantTurn.mockResolvedValueOnce(goalTurn()).mockResolvedValueOnce(goalTurn("goal_update"))
			mocks.executeToolCalls.mockImplementation(() => {
				state.store.update("goal-chat", state.goal.id, { progress: "Still thinking" })
				return Promise.resolve([{ role: "tool", tool_call_id: "call-goal_update", content: "ok" }])
			})
			const { executeChatRun } = await import("./execution")
			await executeChatRun(state.run, { messages: [] })
			expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
			expect(state.store.get("goal-chat")?.status).toBe("blocked")
			expect(mocks.emitRunNotice).toHaveBeenCalledWith(state.run, expect.stringContaining("unfinished"))
		} finally {
			state.close()
		}
	})
	it.each(["read_tool_result", "loop_results", "tool_job_status", "tool_job_wait"])(
		"lets %s inspect work after a reminder before completing the goal",
		async (name) => {
			const state = await savedGoalRun()
			try {
				mocks.streamAssistantTurn
					.mockResolvedValueOnce(goalTurn(undefined, "Need to verify the result"))
					.mockResolvedValueOnce(goalTurn(name))
					.mockResolvedValueOnce(goalTurn("goal_complete"))
					.mockResolvedValueOnce(goalTurn(undefined, "Verified and complete"))
				mocks.executeToolCalls.mockImplementation((input: ExecuteToolCallsInput) => {
					if (input.toolCalls[0].function!.name === "goal_complete")
						state.store.complete("goal-chat", state.goal.id, "Verified canonical result")
					return Promise.resolve([
						{ role: "tool", tool_call_id: input.toolCalls[0].id, content: "Verified canonical result" },
					])
				})
				const { executeChatRun } = await import("./execution")
				await executeChatRun(state.run, { messages: [] })
				expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(4)
				expect(state.store.get("goal-chat")?.status).toBe("completed")
				expect(mocks.emitRunNotice).not.toHaveBeenCalled()
				const request = mocks.streamAssistantTurn.mock.calls[2][0] as AssistantTurnInput
				expect(request.messages).toContainEqual(
					expect.objectContaining({ role: "tool", content: "Verified canonical result" }),
				)
			} finally {
				state.close()
			}
		},
	)
	it.each(["semantic", "reference_only"] as const)(
		"restores goal continuity on the same request after %s compaction",
		async (mode) => {
			const state = await savedGoalRun()
			try {
				const { activateContextSummary, loadActiveContextSnapshot } =
					await vi.importActual<typeof import("./context-store")>("./context-store")
				const source = Number(
					state.handle.stmts.insertMessage.run("goal-chat", "user", "Make three panels", 1).lastInsertRowid,
				)
				const usefulText = "Panel one is done. Finish panels two and three next."
				const useful = activateContextSummary(
					{
						sessionId: "goal-chat",
						expectedSnapshotId: null,
						content: usefulText,
						sourceMessageIds: [source],
						retainedMessageIds: [],
						mode: "semantic",
					},
					state.handle.db,
				)
				mocks.loadActiveContextSnapshot.mockReturnValue(loadActiveContextSnapshot("goal-chat", state.handle.db))
				mocks.activateContextSummary.mockImplementationOnce(
					(input: Parameters<typeof activateContextSummary>[0]) =>
						activateContextSummary(input, state.handle.db),
				)
				const nextSummary =
					mode === "semantic"
						? "Panels one and two are done; finish panel three."
						: "Retrieve prior history with read_chat_messages."
				const expectedContinuity = mode === "semantic" ? nextSummary : usefulText
				mocks.compactionThreshold.mockReturnValue(100)
				mocks.estimateRequestTokens.mockReturnValueOnce(200).mockReturnValue(0)
				mocks.compactStoredConversation.mockResolvedValueOnce({
					wireMessages: [{ role: "assistant", content: nextSummary }],
					summaryContent: nextSummary,
					summaryMode: mode,
					sourceMessageIds: [useful.summaryMessageId],
					retainedMessageIds: [],
				})
				mocks.streamAssistantTurn
					.mockResolvedValueOnce(goalTurn("set_status"))
					.mockResolvedValueOnce(goalTurn("goal_complete"))
					.mockResolvedValueOnce(goalTurn(undefined, "Done"))
				mocks.executeToolCalls.mockImplementation((input: ExecuteToolCallsInput) => {
					if (input.toolCalls[0].function!.name === "goal_complete")
						state.store.complete("goal-chat", state.goal.id, "Verified manifest")
					return Promise.resolve([{ role: "tool", tool_call_id: input.toolCalls[0].id, content: "ok" }])
				})
				const { executeChatRun } = await import("./execution")
				await executeChatRun(state.run, { messages: [] })
				expect(mocks.compactStoredConversation).toHaveBeenCalledOnce()
				if (mode === "semantic") expect(mocks.activateContextSummary).toHaveBeenCalledOnce()
				else expect(mocks.activateContextSummary).not.toHaveBeenCalled()
				expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(3)
				for (const [request] of mocks.streamAssistantTurn.mock.calls.slice(0, 2)) {
					const goalMessages = (request as AssistantTurnInput).messages.filter(
						(message) =>
							message.role === "system" &&
							typeof message.content === "string" &&
							message.content.includes(state.goal.objective),
					)
					expect(goalMessages).toHaveLength(1)
					expect(JSON.stringify(goalMessages)).toContain(state.goal.done_when)
					const text = JSON.stringify((request as AssistantTurnInput).messages)
					expect(text.split(expectedContinuity)).toHaveLength(2)
				}
				if (mode === "reference_only") {
					const candidate = (mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).messages
					expect(JSON.stringify(candidate)).toContain(usefulText)
				}
				expect(state.store.get("goal-chat")?.status).toBe("completed")
			} finally {
				state.close()
			}
		},
	)
	it("protects saved continuity during emergency context recovery", async () => {
		const state = await savedGoalRun()
		try {
			const { activateContextSummary, loadActiveContextSnapshot } =
				await vi.importActual<typeof import("./context-store")>("./context-store")
			const source = Number(
				state.handle.stmts.insertMessage.run("goal-chat", "user", "Make three panels", 1).lastInsertRowid,
			)
			const usefulText = "Panel one is done; finish two and three next."
			activateContextSummary(
				{
					sessionId: "goal-chat",
					expectedSnapshotId: null,
					content: usefulText,
					sourceMessageIds: [source],
					retainedMessageIds: [],
					mode: "semantic",
				},
				state.handle.db,
			)
			mocks.loadActiveContextSnapshot.mockReturnValue(loadActiveContextSnapshot("goal-chat", state.handle.db))
			mocks.compactionThreshold.mockReturnValue(100)
			mocks.estimateRequestTokens.mockReturnValueOnce(200).mockReturnValue(0)
			mocks.compactStoredConversation.mockRejectedValueOnce(new Error("Empty compaction result"))
			mocks.recoverBoundedContext.mockImplementationOnce((messages: AssistantTurnInput["messages"]) => {
				const retained = messages.filter((message) => message.role === "system" || message.role === "user")
				expect(JSON.stringify(retained)).toContain(usefulText)
				return { messages: retained, safetyTokens: 0, omittedMessages: 1, reducedMessages: 0 }
			})
			mocks.streamAssistantTurn
				.mockResolvedValueOnce(goalTurn("goal_complete"))
				.mockResolvedValueOnce(goalTurn(undefined, "Done"))
			mocks.executeToolCalls.mockImplementation(() => {
				state.store.complete("goal-chat", state.goal.id, "Verified manifest")
				return Promise.resolve([{ role: "tool", tool_call_id: "call-goal_complete", content: "ok" }])
			})
			const { executeChatRun } = await import("./execution")
			await executeChatRun(state.run, { messages: [] })
			expect(mocks.recoverBoundedContext).toHaveBeenCalledOnce()
			expect(
				JSON.stringify((mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).messages),
			).toContain(usefulText)
			expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		} finally {
			state.close()
		}
	})
	it("waits for accepted jobs instead of repeatedly polling the model", async () => {
		const state = await savedGoalRun()
		try {
			const jobs = new ToolJobStore(state.handle.db)
			const job = jobs.create({
				name: "generate_image",
				args: {},
				callId: "image",
				mode: "async",
				owner: {
					userId: currentUserId(),
					sessionId: "goal-chat",
					goalId: state.goal.id,
					runId: "run",
					workspace: "/tmp",
				},
				resources: [],
				dependencies: [],
			})
			const { executeChatRun } = await import("./execution")
			await executeChatRun(state.run, { messages: [] })
			expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
			expect(state.store.get("goal-chat")).toMatchObject({ status: "waiting", waiting_job_ids: [job.id] })
		} finally {
			state.close()
		}
	})
	it.each(["paused", "blocked", "cancelled"] as const)("does not force continuation of a %s goal", async (status) => {
		const state = await savedGoalRun()
		try {
			state.store.update("goal-chat", state.goal.id, { status, progress: "User instruction or concrete blocker" })
			const { executeChatRun } = await import("./execution")
			await executeChatRun(state.run, { messages: [] })
			expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
			expect(state.store.get("goal-chat")?.status).toBe(status)
		} finally {
			state.close()
		}
	})
	it("rejects a stale queued goal resume before any model dispatch", async () => {
		const state = await savedGoalRun()
		try {
			state.store.update("goal-chat", state.goal.id, { status: "paused" })
			const { executeChatRun } = await import("./execution")
			await executeChatRun(state.run, { messages: [], goalResume: { id: state.goal.id, revision: 1 } })
			expect(mocks.prepareChatExecutionContext).not.toHaveBeenCalled()
			expect(mocks.streamAssistantTurn).not.toHaveBeenCalled()
		} finally {
			state.close()
		}
	})
	it("keeps goal identity and criteria after a provider error", async () => {
		const state = await savedGoalRun()
		try {
			mocks.streamAssistantTurn.mockRejectedValueOnce(new Error("Provider unavailable"))
			const { executeChatRun } = await import("./execution")
			await executeChatRun(state.run, { messages: [] })
			expect(state.store.get("goal-chat")).toMatchObject({
				id: state.goal.id,
				objective: state.goal.objective,
				done_when: state.goal.done_when,
				status: "blocked",
				progress: "Provider unavailable",
			})
		} finally {
			state.close()
		}
	})
	it.each(["Hello from Clara.", "<think>private reasoning</think>Hello.", "<think>unfinished reasoning"])(
		"leaves speech generation to explicit model tool calls: %s",
		async (text) => {
			const run = fakeRun()
			run.sessionId = "tts-chat"
			run.streamEvents.push({ type: "text", text })
			run.pendingMessageEvents.push({ type: "text", text: "Pending response text." })
			const { executeChatRun } = await import("./execution")
			await executeChatRun(run, { messages: [] })
			expect(mocks.executeToolCalls).not.toHaveBeenCalled()
			expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		},
	)
})
