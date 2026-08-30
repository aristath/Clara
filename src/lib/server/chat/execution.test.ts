import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AssistantTurnInput } from "./assistant-turn"
import type { ChatRun, SteeredMessage } from "./run-state"
import type { ExecuteToolCallsInput } from "./tool-execution"

const mocks = vi.hoisted(() => ({
	beginAgentWork: vi.fn(),
	finishAgentWork: vi.fn(),
	interruptAutonomy: vi.fn(),
	wakeScheduler: vi.fn(),
	queueChatEmbeddingIndex: vi.fn(),
	prepareChatExecutionContext: vi.fn(),
	streamAssistantTurn: vi.fn(),
	executeToolCalls: vi.fn(),
	compactConversation: vi.fn(),
	estimateTokens: vi.fn(),
	emitChatActivity: vi.fn(),
	emitRunCompact: vi.fn(),
	emitRunError: vi.fn(),
	emitRunSteer: vi.fn(),
	emitRunText: vi.fn(),
	emitRunToolPart: vi.fn(),
	finishRun: vi.fn(),
	persistAssistant: vi.fn(),
	drainSteeringQueue: vi.fn(),
	enqueueSteer: vi.fn(),
	splitAssistantMessage: vi.fn(),
	toWireMessages: vi.fn(),
	generateChatTitle: vi.fn(),
	getSessionsHandle: vi.fn(),
}))

vi.mock("../autonomy/service", () => ({
	interruptAutonomy: mocks.interruptAutonomy,
}))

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
	estimateTokens: mocks.estimateTokens,
}))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
	emitRunCompact: mocks.emitRunCompact,
	emitRunError: mocks.emitRunError,
	emitRunSteer: mocks.emitRunSteer,
	emitRunText: mocks.emitRunText,
	emitRunToolPart: mocks.emitRunToolPart,
	finishRun: mocks.finishRun,
	persistAssistant: mocks.persistAssistant,
	drainSteeringQueue: mocks.drainSteeringQueue,
	enqueueSteer: mocks.enqueueSteer,
	splitAssistantMessage: mocks.splitAssistantMessage,
}))

vi.mock("./messages", () => ({
	toWireMessages: mocks.toWireMessages,
}))

vi.mock("./titles", () => ({
	generateChatTitle: mocks.generateChatTitle,
}))

vi.mock("../core/user-db", () => ({
	getSessionsHandle: mocks.getSessionsHandle,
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
		status: "running",
		createdAt: 1000,
		updatedAt: 1000,
		persistedAt: 1000,
		persistedLength: 0,
		assistantContent: "",
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: true,
	}
}

describe("chat execution", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.beginAgentWork.mockReturnValue(mocks.finishAgentWork)
		mocks.getSessionsHandle.mockReturnValue({ id: "user-store" })
		mocks.generateChatTitle.mockResolvedValue("Generated title")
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

	it("interrupts autonomy before starting foreground chat work", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()

		await executeChatRun(run, {
			messages: [{ role: "user", content: "hello" }],
		})

		expect(mocks.interruptAutonomy).toHaveBeenCalledWith("User chat started")
		expect(mocks.beginAgentWork).toHaveBeenCalledWith("chat", "chat-run-1")
		expect(mocks.interruptAutonomy.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.beginAgentWork.mock.invocationCallOrder[0],
		)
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
			input.onPart?.({ type: "tool_call", id: "tool-1", name: "run_shell", args: '{"cmd":"date"}' })
			input.onTrace?.("\nTool call: `run_shell`\n")
			input.onPart?.({ type: "tool_result", id: "tool-1", name: "run_shell", result: "ok" })
			input.onTrace?.("\nTool result: `run_shell`\n")
			return Promise.resolve([{ role: "tool", tool_call_id: "tool-1", content: "ok" }])
		})

		await executeChatRun(run, {
			messages: [{ role: "user", content: "hello" }],
		})

		expect(mocks.executeToolCalls).toHaveBeenCalledWith(
			expect.objectContaining({
				onPart: expect.any(Function) as unknown,
			}),
		)
		expect(mocks.emitRunToolPart.mock.calls.map((call) => (call[1] as { type: string }).type)).toEqual([
			"tool_call",
			"tool_result",
		])
	})

	it("adds a pre-turn tool-intent notice when the user request matches configured phrases", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: {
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

	it("forces a corrective continuation when the assistant claims an action without tool calls", async () => {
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
				emittedContent: "I'll check that now.",
				assistantContent: "I'll check that now.",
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
		expect(mocks.persistAssistant).toHaveBeenLastCalledWith(run, "steered reply")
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

	it("stops accepting steers before final async compaction work", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 10 },
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [],
		})
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "final answer",
			assistantContent: "final answer",
			lastUsageTokens: 9,
			tokenSeq: 0,
			toolCalls: [],
		})
		mocks.compactConversation.mockImplementationOnce(() => {
			expect(run.acceptingSteers).toBe(false)
			return Promise.resolve([{ role: "assistant", content: "compact" }])
		})

		await executeChatRun(run, { messages: [{ role: "user", content: "do the thing" }] })

		expect(mocks.compactConversation).toHaveBeenCalledTimes(1)
		expect(run.acceptingSteers).toBe(false)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
})
