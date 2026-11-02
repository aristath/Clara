import { defaultToolIntentGuard } from "@clara/shared"
import { prepareSystemContext } from "./system-context"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { chatStore } from "./file-store"
import { fixtureSession, resetTestChatFiles } from "./file-test-support"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { currentUserId } from "../core/users"
import type { AssistantTurnInput } from "./assistant-turn"
import type { ChatExecutionContext } from "./context"
import type { ChatRun, SteeredMessage } from "./run-state"
import type { ExecuteToolCallsInput } from "./tool-execution"
const mocks = vi.hoisted(() => ({
	beginAgentWork: vi.fn(),
	finishAgentWork: vi.fn(),
	queueChatEmbeddingIndex: vi.fn(),
	prepareChatExecutionContext: vi.fn(),
	prepareSystemContext: vi.fn<typeof prepareSystemContext>(),
	streamAssistantTurn: vi.fn(),
	executeToolCalls: vi.fn(),
	recordContextDiagnostic: vi.fn(),
	nativeContext: vi.fn(),
	estimateTokens: vi.fn(),
	estimateRequestTokens: vi.fn(),
	estimateRequestSafetyTokens: vi.fn(),
	resolveEffectiveContextWindow: vi.fn(),
	resolvePlanningContextWindow: vi.fn(),
	contextSafetyMargin: vi.fn(),
	isContextSizeError: vi.fn(
		(error: unknown) =>
			error instanceof Error && /maximum context length|context_length_exceeded/i.test(error.message),
	),
	emitChatActivity: vi.fn(),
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
	loadChatMessages: vi.fn(),
	getChatSession: vi.fn(),
	activateContextSummary: vi.fn(),
	fetchModelContextWindow: vi.fn(),
	releaseMcpLease: vi.fn(),
}))
vi.mock("../core/agent-busy", () => ({
	beginAgentWork: mocks.beginAgentWork,
}))
vi.mock("./search", () => ({
	queueChatEmbeddingIndex: mocks.queueChatEmbeddingIndex,
}))
vi.mock("./context", () => ({
	prepareChatExecutionContext: async (input: { sessionId?: string }) => {
		const context = (await mocks.prepareChatExecutionContext(input)) as ChatExecutionContext
		const initial = context.systemMessages.find((m) => m.role === "system")?.content
		const systemMessages = context.systemMessages.length
			? context.systemMessages
			: [{ role: "system" as const, content: "Base context" }]
		const systemContext = (_omitted = 0, newThought = false) =>
			mocks.prepareSystemContext({
				newThought,
				settings: Object.assign(
					{
						llmBaseUrl: "",
						llmApiKey: "",
						workspace: "/tmp",
						mcpServers: [],
						memoryStore: {},
					},
					context.settings,
				),
				workspace: context.workspace ?? "/tmp",
				sessionId: input.sessionId,
				exposure: context.toolExposure,
				lease: context.mcpLease,
				additionalSystemPrompt: typeof initial === "string" && !initial.includes("REFRESH_") ? initial : "",
			})
		return {
			...context,
			toolPermissionScope: context.toolPermissionScope ?? { profile: "chat", settings: context.settings },
			systemMessages,
			systemContext,
			contextFrame: {
				template: { kind: "default", path: "fixture", sha256: "fixture" },
				shortcodes: [],
				render: () => "Base context",
			},
		}
	},
}))
vi.mock("./assistant-turn", () => ({
	streamAssistantTurn: mocks.streamAssistantTurn,
}))
vi.mock("./tool-execution", () => ({
	executeToolCalls: mocks.executeToolCalls,
}))
vi.mock("./context-budget", () => ({
	estimateTokens: mocks.estimateTokens,
	estimateRequestTokens: mocks.estimateRequestTokens,
	estimateRequestSafetyTokens: mocks.estimateRequestSafetyTokens,
	resolveEffectiveContextWindow: mocks.resolveEffectiveContextWindow,
	resolvePlanningContextWindow: mocks.resolvePlanningContextWindow,
	contextSafetyMargin: mocks.contextSafetyMargin,
	isContextSizeError: mocks.isContextSizeError,
}))
vi.mock("./request-budget", async (original) => ({
	...(await original<typeof import("./request-budget")>()),
	assertRequestBudget: vi.fn(),
}))
vi.mock("./context-engine.ts", async (original) => {
	const actual = await original<typeof import("./context-engine.ts")>()
	return {
		...actual,
		contextCall: (...args: Parameters<typeof actual.contextCall>) => {
			mocks.nativeContext(...args)
			return actual.contextCall(...args)
		},
	}
})
vi.mock("./context-diagnostics", () => ({ recordContextDiagnostic: mocks.recordContextDiagnostic }))
vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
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
vi.mock("./sessions", () => ({
	loadChatMessages: mocks.loadChatMessages,
	getChatSession: mocks.getChatSession,
}))
vi.mock("../integrations/llm", () => ({
	fetchModelContextWindow: mocks.fetchModelContextWindow,
}))
function fakeRun(): ChatRun {
	return {
		userId: "user-1",
		id: "chat-run-1",
		sessionId: "",
		assistantMessageId: 0,
		assistantMessageCreatedAt: 1000,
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
// Load the large mocked server graph outside individual assertion timers.
beforeAll(async () => {
	await import("./execution")
}, 30000)
beforeEach(() => {
	resetTestChatFiles(chatStore())
	vi.resetAllMocks()
	mocks.prepareSystemContext.mockImplementation(prepareSystemContext)
	mocks.beginAgentWork.mockReturnValue(mocks.finishAgentWork)
	mocks.loadChatMessages.mockReturnValue([])
	mocks.activateContextSummary.mockReturnValue({ summaryMessageId: 90, snapshotId: 91, highWaterMessageId: 13 })
	mocks.fetchModelContextWindow.mockResolvedValue(8000)
	mocks.estimateRequestTokens.mockReturnValue(0)
	mocks.estimateRequestSafetyTokens.mockReturnValue(0)
	mocks.resolveEffectiveContextWindow.mockReturnValue(262144)
	mocks.resolvePlanningContextWindow.mockImplementation(
		(configured: number | undefined, discovered: number | undefined) =>
			(configured && configured > 0 ? configured : discovered) ?? 16384,
	)
	mocks.contextSafetyMargin.mockReturnValue(1)
	mocks.generateChatTitle.mockResolvedValue("Generated title")
	mocks.releaseMcpLease.mockResolvedValue(undefined)
	mocks.prepareChatExecutionContext.mockResolvedValue({
		settings: { defaultModel: "model", contextSize: 0, memoryContext: { enabled: false } },
		modelContextWindow: 262144,
		effectiveTemperature: undefined,
		cleanMessages: [],
		client: {},
		mcpLease: { release: mocks.releaseMcpLease },
		toolContext: {},
		toolPermissionScope: { profile: "chat", settings: {} },
		toolExposure: { visibleTools: () => [], execute: vi.fn(), isDiscoveryTool: () => false },
		tools: [],
		workspace: "/tmp",
		systemMessages: [{ role: "system", content: "Base context" }],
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
	mocks.drainSteeringQueue.mockImplementation((run: ChatRun) => run.steeringQueue.splice(0, run.steeringQueue.length))
	mocks.enqueueSteer.mockImplementation((run: ChatRun, message: SteeredMessage) => {
		run.steeringQueue.push(message)
	})
	mocks.splitAssistantMessage.mockReturnValue(10)
	mocks.messageParamText.mockImplementation((message: { content?: unknown }) =>
		typeof message.content === "string" ? message.content : "",
	)
	// Project steer content to a plain user wire message carrying its text.
	mocks.toWireMessages.mockImplementation((message: { role: string; content: unknown }) => {
		const parts =
			(
				message.content as {
					parts?: {
						type: string
						text?: string
					}[]
				}
			).parts ?? []
		const text = parts
			.filter((part) => part.type === "text")
			.map((part) => part.text ?? "")
			.join(" ")
		return Promise.resolve([{ role: "user", content: text }])
	})
})
describe("chat execution", () => {
	it.each(["<think>Private planning: I'll read this as a preference.</think>", ""])(
		"recovers a foreground turn with no visible answer (%j) without promoting reasoning",
		async (content) => {
			const { executeChatRun } = await import("./execution")
			const run = fakeRun()
			mocks.streamAssistantTurn.mockResolvedValueOnce({
				assistantContent: content,
				emittedContent: content,
				hasVisibleContent: false,
				tokenSeq: 1,
				toolCalls: [],
			})
			await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })
			expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
			const retry = mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput
			expect(retry.reasoningEffort).toBe("off")
			expect(
				retry.messages.some(
					(message) =>
						message.role === "system" &&
						typeof message.content === "string" &&
						message.content.includes("without a visible response"),
				),
			).toBe(true)
			expect(JSON.stringify(retry.messages)).not.toContain("Private planning")
			expect(mocks.executeToolCalls).not.toHaveBeenCalled()
			expect(mocks.emitChatActivity).not.toHaveBeenCalledWith(
				run,
				"tool_intent_guard.post_turn",
				expect.anything(),
			)
			expect(mocks.emitChatActivity).toHaveBeenCalledWith(run, "chat.response.recovery", {
				requestIndex: 1,
				reason: "missing_visible_response",
			})
			expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		},
	)
	it("reports an unsuccessful answer recovery instead of silently completing or retrying indefinitely", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.streamAssistantTurn.mockResolvedValue({
			assistantContent: "<think>Still thinking.</think>",
			emittedContent: "<think>Still thinking.</think>",
			hasVisibleContent: false,
			tokenSeq: 1,
			toolCalls: [],
		})
		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "error", expect.stringContaining("visible response"))
	})
	it("recovers a missing answer after a tool result without executing the tool again", async () => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		const call = { id: "inspect", function: { name: "tools_list", arguments: "{}" } }
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({ assistantContent: "", emittedContent: "", tokenSeq: 0, toolCalls: [call] })
			.mockResolvedValueOnce({
				assistantContent: "<think>The tool succeeded.</think>",
				emittedContent: "<think>The tool succeeded.</think>",
				tokenSeq: 1,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockResolvedValueOnce([
			{ role: "tool", tool_call_id: "inspect", content: "Tools listed successfully" },
		])
		await executeChatRun(run, { messages: [{ role: "user", content: "What tools are available?" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(3)
		expect(mocks.executeToolCalls).toHaveBeenCalledOnce()
		const retry = mocks.streamAssistantTurn.mock.calls[2][0] as AssistantTurnInput
		expect(retry.reasoningEffort).toBe("off")
		expect(retry.messages.filter((message) => message.role === "tool")).toEqual([
			expect.objectContaining({ tool_call_id: "inspect", content: "Tools listed successfully" }),
		])
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
	it.each(["visible-answer", "inline-action"])("allows an empty continuation after a completed %s", async (kind) => {
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				assistantContent:
					kind === "visible-answer" ? "Here is your answer." : "<think>Saving a memory.</think>",
				emittedContent: kind === "visible-answer" ? "Here is your answer." : "<think>Saving a memory.</think>",
				tokenSeq: 1,
				toolCalls:
					kind === "visible-answer"
						? [{ id: "status", function: { name: "set_status", arguments: "{}" } }]
						: [],
				...(kind === "inline-action"
					? {
							shortcodeMessages: [{ role: "system", content: "Memory saved." }],
							shortcodeContinue: true,
						}
					: {}),
			})
			.mockResolvedValueOnce({ assistantContent: "", emittedContent: "", tokenSeq: 1, toolCalls: [] })
		mocks.executeToolCalls.mockResolvedValueOnce([{ role: "tool", tool_call_id: "status", content: "Status set" }])
		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.emitChatActivity).not.toHaveBeenCalledWith(run, "chat.response.recovery", expect.anything())
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
	it.each(["own-thought", "follow-up", "autonomy", "inner-profile", "playbook-profile"])(
		"preserves intentional silence for %s",
		async (kind) => {
			const { executeChatRun } = await import("./execution")
			const run = fakeRun()
			if (kind === "autonomy") {
				const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
				mocks.prepareChatExecutionContext.mockResolvedValueOnce({ ...context, autonomyInput: [] })
			}
			if (kind === "inner-profile" || kind === "playbook-profile") {
				const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
				mocks.prepareChatExecutionContext.mockResolvedValueOnce({
					...context,
					toolPermissionScope: {
						...context.toolPermissionScope,
						profile: kind === "inner-profile" ? "inner_thought" : "playbooks",
					},
				})
			}
			mocks.streamAssistantTurn.mockResolvedValueOnce({
				assistantContent: "<think>A private thought.</think>",
				emittedContent: "<think>A private thought.</think>",
				hasVisibleContent: false,
				tokenSeq: 1,
				toolCalls: [],
			})
			await executeChatRun(run, {
				messages: [{ role: "user", content: "hello" }],
				...(kind === "own-thought" ? { newThoughtMessageId: 123 } : {}),
				...(kind === "follow-up" ? { followUp: true } : {}),
			})
			expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
			expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		},
	)
	it("selects retry observations with history while protecting the source question and current state", async () => {
		const budget = await vi.importActual<typeof import("./context-budget")>("./context-budget")
		const { tagMessageReference } = await import("./message-projection")
		const history = tagMessageReference(
			{ role: "assistant", content: "Old history ".repeat(450) },
			{ sessionId: "retry", messageId: 1 },
		)
		const question = tagMessageReference(
			{ role: "user", content: "Current question" },
			{ sessionId: "retry", messageId: 2 },
		)
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			modelContextWindow: 4000,
			requestMessageIds: [2],
			cleanMessages: [history, question],
		})
		mocks.estimateRequestSafetyTokens.mockImplementation(budget.estimateRequestSafetyTokens)
		mocks.prepareSystemContext.mockResolvedValue({
			template: { kind: "default", path: "fixture", sha256: "fixture" },
			shortcodes: [],
			render: (omitted = 0) => `Stable instructions; omitted=${omitted}`,
			runtime: () => "Current state",
		})
		mocks.streamAssistantTurn.mockImplementationOnce((input: AssistantTurnInput) => {
			expect(JSON.stringify(input.messages)).toContain("Old history")
			const receipt = {
				role: "system" as const,
				name: "shortcode_receipt",
				content: "Accepted result ".repeat(400),
			}
			const selected = input.retryMessages!([receipt])
			expect(JSON.stringify(selected)).not.toContain("Old history")
			expect(JSON.stringify(selected)).toContain("Current question")
			expect(JSON.stringify(selected)).toContain("omitted=1")
			expect(selected).toContainEqual(receipt)
			expect(selected.filter((message) => "name" in message && message.name === "clara_runtime")).toHaveLength(1)
			expect(budget.estimateRequestSafetyTokens(selected)).toBeLessThan(4000 - 256)
			return Promise.resolve({
				assistantContent: "Recovered",
				emittedContent: "Recovered",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		})
		const { executeChatRun } = await import("./execution")
		const run = fakeRun()
		await executeChatRun(run, { messages: [], maxTokens: 256 })
		expect(mocks.emitRunError).not.toHaveBeenCalled()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
	it("budgets a growing runtime snapshot before recalling memories on a tool continuation", async () => {
		const budget = await vi.importActual<typeof import("./context-budget")>("./context-budget")
		const { tagMessageReference } = await import("./message-projection")
		const memory = await import("../memory/context")
		const recall = vi.spyOn(memory, "loadRecollections").mockResolvedValue(new Map())
		const run = fakeRun()
		run.sessionId = "growing-state"
		run.assistantMessageId = 3
		run.rootAssistantMessageId = 3
		fixtureSession(chatStore(), run.sessionId)
		const history = tagMessageReference(
			{ role: "assistant", content: "History ".repeat(450) },
			{ sessionId: run.sessionId, messageId: 1 },
		)
		const question = tagMessageReference(
			{ role: "user", content: "Current question" },
			{ sessionId: run.sessionId, messageId: 2 },
		)
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			settings: { ...context.settings, memoryContext: { enabled: true } },
			modelContextWindow: 4000,
			requestMessageIds: [2],
			cleanMessages: [history, question],
		})
		mocks.estimateRequestSafetyTokens.mockImplementation(budget.estimateRequestSafetyTokens)
		const frame = (state: string) => ({
			template: { kind: "default" as const, path: "fixture", sha256: "fixture" },
			shortcodes: [],
			render: () => "Stable instructions",
			runtime: () => state,
		})
		mocks.prepareSystemContext
			.mockResolvedValueOnce(frame("Small note"))
			.mockResolvedValue(frame("Working note ".repeat(250)))
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "",
			assistantContent: "Updating my note.",
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [
				{
					id: "note-update",
					function: { name: "conversation_memory_write", arguments: '{"content":"Updated note"}' },
				},
			],
		})
		mocks.executeToolCalls.mockResolvedValueOnce([{ role: "tool", tool_call_id: "note-update", content: "Saved" }])
		try {
			const { executeChatRun } = await import("./execution")
			await executeChatRun(run, { sessionId: run.sessionId, messages: [], maxTokens: 256 })
			expect(mocks.emitRunError).not.toHaveBeenCalled()
			expect(recall).toHaveBeenCalledTimes(2)
			expect([...recall.mock.calls[0][3]!]).toEqual([1, 2])
			expect([...recall.mock.calls[1][3]!]).toEqual([2, 3])
			expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
			const first = (mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).messages
			const second = (mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput).messages
			expect(JSON.stringify(first)).toContain("History History")
			expect(JSON.stringify(second)).not.toContain("History History")
			expect(JSON.stringify(second)).toContain("Current question")
			expect(JSON.stringify(second)).not.toContain("Small note")
			expect(
				second.filter(
					(m) =>
						"name" in m &&
						m.name === "clara_runtime" &&
						typeof m.content === "string" &&
						m.content.includes('"kind":"context_state"'),
				),
			).toHaveLength(1)
			expect(second).toContainEqual({ role: "tool", tool_call_id: "note-update", content: "Saved" })
			const omissions = mocks.emitChatActivity.mock.calls.filter(
				(call) => call[1] === "chat.context.window_changed",
			)
			expect(omissions).toHaveLength(1)
			expect(omissions[0][2]).toMatchObject({ omittedMessages: 1 })
		} finally {
			recall.mockRestore()
		}
	})
	it.each([false, true])(
		"keeps shortcode receipts distinct and only continues when requested (%s)",
		async (continueOnResult) => {
			const { executeChatRun } = await import("./execution")
			const snapshots: AssistantTurnInput["messages"][] = []
			const initial = {
				assistantContent: "<image>A garden</image>",
				contextContent: "",
				emittedContent: "",
				hasVisibleContent: false,
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
				shortcodeMessages: [
					{ role: "user", name: "shortcode_receipt", content: "<image> ✓\nAsset: saved-image" },
				],
				shortcodeContinue: continueOnResult,
			}
			mocks.streamAssistantTurn.mockImplementationOnce((input: AssistantTurnInput) => {
				snapshots.push(structuredClone(input.messages))
				return initial
			})
			if (continueOnResult)
				mocks.streamAssistantTurn.mockImplementationOnce((input: AssistantTurnInput) => {
					snapshots.push(structuredClone(input.messages))
					return { ...initial, assistantContent: "Done.", shortcodeMessages: [], shortcodeContinue: false }
				})
			const completeStep = vi.fn<(calls: readonly string[]) => void>()
			const prepared = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
			mocks.prepareChatExecutionContext.mockResolvedValueOnce({
				...prepared,
				toolExposure: { ...prepared.toolExposure, completeStep },
			})
			await executeChatRun(fakeRun(), { messages: [{ role: "user", content: "Use the image element" }] })
			expect(completeStep.mock.calls.every(([calls]) => calls.length === 0)).toBe(true)
			expect(completeStep).toHaveBeenCalled()
			expect(snapshots).toHaveLength(continueOnResult ? 2 : 1)
			if (continueOnResult) {
				const wire = snapshots[1]
				expect(
					wire.filter((m) => m.role === "assistant" && m.content === "<image>A garden</image>"),
				).toHaveLength(0)
				expect(wire.filter((m) => m.role === "user" && m.name === "shortcode_receipt")).toHaveLength(1)
				expect(wire.filter((m) => "tool_calls" in m)).toHaveLength(0)
			}
		},
	)
	it("refreshes the room on the next generation, including after a tool continuation", async () => {
		const { presenceStore } = await import("../presence/store")
		const { roomContext } = await import("../presence/context")
		presenceStore().write("REFRESH_BEFORE", "refresh-before", Date.now() - 60000)
		const initialRoom = await roomContext()
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			systemMessages: [{ role: "system", content: `Static instructions\n\n${initialRoom}` }],
		})
		const snapshots: string[] = []
		mocks.streamAssistantTurn
			.mockImplementationOnce((input: AssistantTurnInput) => {
				snapshots.push(JSON.stringify(input.messages))
				presenceStore().write("REFRESH_AFTER", "refresh-after")
				return {
					emittedContent: "",
					assistantContent: "",
					lastUsageTokens: 0,
					tokenSeq: 0,
					toolCalls: [
						{
							index: 0,
							id: "refresh-call",
							type: "function",
							function: { name: "presence_read", arguments: "{}" },
						},
					],
				}
			})
			.mockImplementationOnce((input: AssistantTurnInput) => {
				snapshots.push(JSON.stringify(input.messages))
				return {
					emittedContent: "Done",
					assistantContent: "Done",
					lastUsageTokens: 0,
					tokenSeq: 0,
					toolCalls: [],
				}
			})
		mocks.executeToolCalls.mockResolvedValueOnce([
			{ role: "tool", tool_call_id: "refresh-call", content: "Observed" },
		])
		const { executeChatRun } = await import("./execution")
		await executeChatRun(fakeRun(), { messages: [{ role: "user", content: "Continue" }] })
		expect(snapshots).toHaveLength(2)
		expect(snapshots[0]).toContain("REFRESH_BEFORE")
		expect(snapshots[0]).not.toContain("REFRESH_AFTER")
		expect(snapshots[1]).toContain("REFRESH_AFTER")
		expect(snapshots[1].match(/## The room/g)).toHaveLength(1)
	})
	it("carries the selected effort into every assistant step", async () => {
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			effectiveReasoningEffort: "medium",
			subconsciousModel: true,
		})
		const { executeChatRun } = await import("./execution")
		await executeChatRun(fakeRun(), { messages: [{ role: "user", content: "Hello" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledWith(
			expect.objectContaining({ reasoningEffort: "medium", subconsciousModel: true, innerVoice: false }),
		)
	})
	it("refreshes memory taxonomy context on each assistant request without accumulating old copies", async () => {
		const vocabulary = await import("../memory/vocabulary-context")
		const lookup = vi
			.spyOn(vocabulary, "memoryVocabularyContext")
			.mockResolvedValueOnce('{"names":[]}')
			.mockResolvedValueOnce('{"names":["people"]}')
		try {
			const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
			mocks.prepareChatExecutionContext.mockResolvedValueOnce({
				...context,
				systemMessages: [{ role: "system", content: "Base context" }],
			})
			const requests: string[] = []
			const headers: unknown[] = []
			mocks.streamAssistantTurn.mockImplementation((input: AssistantTurnInput) => {
				headers.push(input.messages[0].content)
				const states = input.messages.filter(
					(message) =>
						"name" in message &&
						message.name === "clara_runtime" &&
						typeof message.content === "string" &&
						message.content.includes('"kind":"context_state"'),
				)
				expect(states).toHaveLength(1)
				requests.push((JSON.parse((states[0].content as string).split("\n")[1]) as { content: string }).content)
				return Promise.resolve({
					emittedContent: requests.length === 1 ? "" : "Done",
					assistantContent: requests.length === 1 ? "" : "Done",
					lastUsageTokens: 0,
					tokenSeq: 0,
					toolCalls:
						requests.length === 1
							? [{ id: "memory-vocab", function: { name: "memory_create", arguments: "{}" } }]
							: [],
				})
			})
			mocks.executeToolCalls.mockResolvedValueOnce([
				{ role: "tool", tool_call_id: "memory-vocab", content: "Saved" },
			])
			const { executeChatRun } = await import("./execution")
			await executeChatRun(fakeRun(), { messages: [{ role: "user", content: "Store a memory" }] })
			expect(requests).toHaveLength(2)
			expect(headers[1]).toEqual(headers[0])
			expect(requests[0]).toContain('"names":[]')
			expect(requests[1]).toContain("people")
			expect(requests[1]).not.toContain('"names":[]')
		} finally {
			lookup.mockRestore()
		}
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
	it.each([false, true])(
		"supplies the accepted job result regardless of old compaction settings (%s)",
		async (_compact) => {
			const { executeChatRun } = await import("./execution")
			fixtureSession(chatStore(), "chat")
			const store = getToolJobStore()
			const job = store.create({
				name: "himalaya_message_send",
				args: {},
				callId: "send",
				owner: { userId: currentUserId(), sessionId: "chat", runId: "original", workspace: "/tmp" },
				resources: [],
				dependencies: [],
			})
			store.finish(job.id, "succeeded", { ok: true, text: "Email already sent" })
			const run = { ...fakeRun(), sessionId: "chat" }
			await executeChatRun(run, { sessionId: "chat", messages: [], resumeJobIds: [job.id] })
			const input = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
			expect(JSON.stringify(input.messages.filter((m) => m.role !== "system"))).not.toContain("clara_source")
			expect(input.messages).toContainEqual(
				expect.objectContaining({
					role: "system",
					content: expect.stringContaining("Email already sent") as unknown,
				}),
			)
			expect(mocks.executeToolCalls).not.toHaveBeenCalled()
			expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		},
	)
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
		expect(
			mocks.emitRunParts.mock.calls.map(
				(call) =>
					(
						call[1] as {
							type: string
						}[]
					)[0].type,
			),
		).toEqual(["tool_call", "tool_result"])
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
				createdAt: 1000,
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
		const discoveryTool = { type: "function", function: { name: "tools_list" } }
		const revealedTool = { type: "function", function: { name: "mcp__search__web_search" } }
		let revealed = false
		const toolExposure = {
			execute: vi.fn(),
			visibleTools: vi.fn(() => (revealed ? [discoveryTool, revealedTool] : [discoveryTool])),
			completeStep: vi.fn(),
		}
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 0, memoryContext: { enabled: false } },
			modelContextWindow: 262144,
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			toolExposure,
			tools: [discoveryTool],
			workspace: "/tmp",
			systemMessages: [{ role: "system", content: "Base context" }],
		})
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				emittedContent: "",
				assistantContent: "",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [{ id: "reveal-1", function: { name: "tools_list", arguments: "{}" } }],
			})
			.mockResolvedValueOnce({
				emittedContent: "done",
				assistantContent: "done",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockImplementationOnce(() => {
			expect(toolExposure.completeStep).toHaveBeenCalledWith(["tools_list"])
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
		expect(toolExposure.completeStep.mock.calls).toEqual([[["tools_list"]], [[]]])
	})
	it("retains the trailing own-thought system cue across a native tool continuation", async () => {
		const { executeChatRun } = await import("./execution")
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "",
			assistantContent: "",
			lastUsageTokens: 0,
			tokenSeq: 0,
			toolCalls: [{ id: "inspect", function: { name: "tools_list", arguments: "{}" } }],
		})
		mocks.executeToolCalls.mockResolvedValueOnce([
			{ role: "tool", tool_call_id: "inspect", content: "Synthetic discovery result" },
		])
		await executeChatRun(fakeRun(), { messages: [], newThoughtMessageId: 123 })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		for (const [input] of mocks.streamAssistantTurn.mock.calls as [AssistantTurnInput][]) {
			expect(input.newThought).toBe(true)
			expect(input.messages.at(-1)).toMatchObject({
				role: "system",
				name: "clara_control",
				content: expect.stringContaining("No new user message has arrived.") as unknown,
			})
			expect(input.messages[0].content).not.toContain("No new user message has arrived.")
		}
		expect(
			(mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput).messages.some(
				(m: { role: string }) => m.role === "tool",
			),
		).toBe(true)
	})
	it("refreshes common MCP tools that connected after the initial context snapshot", async () => {
		const { executeChatRun } = await import("./execution")
		const search = { type: "function", function: { name: "tools_list" } }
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
		const search = { type: "function", function: { name: "tools_list" } }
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
		expect(mocks.nativeContext).toHaveBeenCalledWith("rolling", [
			expect.any(Array),
			expect.objectContaining({ tools: [search, common] }),
		])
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
			systemMessages: [{ role: "system", content: "Base context" }],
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
		"<think>I'll read this as a preference.</think>Understood.",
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
			systemMessages: [{ role: "system", content: "Base context" }],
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
			systemMessages: [{ role: "system", content: "Base context" }],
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
				content: expect.stringContaining("no inline element or tool call was executed") as unknown,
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
			systemMessages: [{ role: "system", content: "Base context" }],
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
	it("uses saved notice wording and self-corrects into an actual tool call", async () => {
		const { executeChatRun } = await import("./execution")
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			settings: {
				...context.settings,
				toolIntentGuard: {
					...defaultToolIntentGuard(),
					preTurnPhrases: ["inspect"],
					postTurnPhrases: ["I'll read"],
					preTurnNotice: "Inspect as needed: {{matches}}",
					postTurnNotice: "Use an inline element or tool: {{matches}}",
				},
			},
		})
		const call = { id: "read-1", function: { name: "read_file", arguments: '{"path":"notes.md"}' } }
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				assistantContent: "I'll read it now.",
				emittedContent: "I'll read it now.",
				tokenSeq: 0,
				toolCalls: [],
			})
			.mockResolvedValueOnce({ assistantContent: "", emittedContent: "", tokenSeq: 0, toolCalls: [call] })
			.mockResolvedValueOnce({
				assistantContent: "The file contains notes.",
				emittedContent: "The file contains notes.",
				tokenSeq: 0,
				toolCalls: [],
			})
		mocks.executeToolCalls.mockResolvedValueOnce([{ role: "tool", tool_call_id: "read-1", content: "notes" }])
		const run = fakeRun()
		await executeChatRun(run, { messages: [{ role: "user", content: "inspect notes.md" }] })
		expect((mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput).messages).toContainEqual({
			role: "user",
			content: "Inspect as needed: inspect",
		})
		expect((mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput).messages).toContainEqual({
			role: "user",
			content: "Use an inline element or tool: I'll read",
		})
		expect(mocks.executeToolCalls).toHaveBeenCalledWith(expect.objectContaining({ toolCalls: [call] }))
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(3)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
	it.each([false, true])(
		"counts shortcode execution without a duplicate native call (continue=%s)",
		async (shortcodeContinue) => {
			const { executeChatRun } = await import("./execution")
			const run = fakeRun()
			mocks.streamAssistantTurn.mockResolvedValueOnce({
				assistantContent: "I'll remember that. <remember>A standalone fact.</remember>",
				emittedContent: "I'll remember that. A standalone fact.",
				tokenSeq: 0,
				toolCalls: [],
				shortcodeMessages: [{ role: "system", name: "shortcode_receipt", content: "Memory saved." }],
				shortcodeContinue,
			})
			if (shortcodeContinue)
				mocks.streamAssistantTurn.mockResolvedValueOnce({
					assistantContent: "I'll remember that.",
					emittedContent: "I'll remember that.",
					tokenSeq: 0,
					toolCalls: [],
				})
			await executeChatRun(run, { messages: [{ role: "user", content: "Remember a standalone fact." }] })
			expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(shortcodeContinue ? 2 : 1)
			expect(mocks.executeToolCalls).not.toHaveBeenCalled()
			expect(mocks.emitChatActivity).not.toHaveBeenCalledWith(
				run,
				"tool_intent_guard.post_turn",
				expect.anything(),
			)
			expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		},
	)
	it("allows correction through an inline element", async () => {
		const { executeChatRun } = await import("./execution")
		mocks.streamAssistantTurn
			.mockResolvedValueOnce({
				assistantContent: "I'll remember that.",
				emittedContent: "I'll remember that.",
				tokenSeq: 0,
				toolCalls: [],
			})
			.mockResolvedValueOnce({
				assistantContent: "<remember>A standalone fact.</remember>",
				emittedContent: "A standalone fact.",
				tokenSeq: 0,
				toolCalls: [],
				shortcodeMessages: [{ role: "system", name: "shortcode_receipt", content: "Memory saved." }],
			})
		const run = fakeRun()
		await executeChatRun(run, { messages: [{ role: "user", content: "Remember this." }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(2)
		expect(mocks.executeToolCalls).not.toHaveBeenCalled()
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
	it("stops after the original two correction attempts", async () => {
		const { executeChatRun } = await import("./execution")
		mocks.streamAssistantTurn.mockResolvedValue({
			assistantContent: "I'll read it now.",
			emittedContent: "I'll read it now.",
			tokenSeq: 0,
			toolCalls: [],
		})
		const run = fakeRun()
		await executeChatRun(run, { messages: [{ role: "user", content: "Read notes.md" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(3)
		expect(mocks.finishRun).toHaveBeenCalledWith(
			run,
			"error",
			expect.stringContaining("after 2 correction attempts"),
		)
	})
	it("does not nudge or continue when the guard is disabled", async () => {
		const { executeChatRun } = await import("./execution")
		const context = (await mocks.prepareChatExecutionContext()) as ChatExecutionContext
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			...context,
			settings: { ...context.settings, toolIntentGuard: { ...defaultToolIntentGuard(), enabled: false } },
		})
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			assistantContent: "I'll read it now.",
			emittedContent: "I'll read it now.",
			tokenSeq: 0,
			toolCalls: [],
		})
		const run = fakeRun()
		await executeChatRun(run, { messages: [{ role: "user", content: "Read notes.md" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
		expect(
			mocks.emitChatActivity.mock.calls.filter(([, event]) => String(event).startsWith("tool_intent_guard.")),
		).toEqual([])
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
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
			},
			modelContextWindow: 8000,
			effectiveTemperature: undefined,
			cleanMessages: [{ role: "user", content: "read notes" }],
			client: {},
			mcpHandles: [],
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			tools: [],
			workspace: "/tmp",
			systemMessages: [{ role: "system", content: "Base context" }],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(8000)
		mocks.estimateRequestTokens.mockReturnValueOnce(0).mockReturnValueOnce(900).mockReturnValue(100)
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
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "error", "maximum context length is 8192 tokens")
	})
})
describe("chat execution steering", () => {
	it("sends persisted steer and assistant record references through the real projection", async () => {
		const actual = await vi.importActual<typeof import("./messages")>("./messages")
		mocks.toWireMessages.mockImplementation(actual.toWireMessages)
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		fixtureSession(chatStore(), run.sessionId)
		const assistant = chatStore().appendMessage(run.sessionId, "assistant", "Earlier answer", {
			state: "streaming",
		})!
		const assistantId = assistant.id
		run.assistantMessageId = assistantId
		run.assistantMessageCreatedAt = assistant.created_at
		run.rootAssistantMessageId = assistantId
		const steer = chatStore().appendMessage(run.sessionId, "user", {
			parts: [{ type: "text", text: "A spoken correction", source: "speech" }],
		})!
		mocks.streamAssistantTurn.mockImplementationOnce(() => {
			mocks.enqueueSteer(run, { messageId: steer.id, createdAt: steer.created_at, content: steer.content })
			return Promise.resolve({
				emittedContent: "Earlier answer",
				assistantContent: "<think>Hidden</think>Earlier answer",
				lastUsageTokens: 0,
				tokenSeq: 0,
				toolCalls: [],
			})
		})
		await executeChatRun(run, { messages: [] })
		expect(mocks.emitRunError).not.toHaveBeenCalled()
		const continuation = mocks.streamAssistantTurn.mock.calls[1][0] as AssistantTurnInput
		const source = continuation.messages.find(
			(message) =>
				message.role === "user" &&
				typeof message.content === "string" &&
				message.content.includes("A spoken correction"),
		)!
		expect(
			continuation.messages.some(
				(m) => typeof m.content === "string" && m.content.includes('"message_id":' + steer.id),
			),
		).toBe(true)
		expect(source.content).toContain("Spoken message transcribed from audio")
		for (const saved of [assistant, steer]) {
			const observation = continuation.messages.find(
				(m) => typeof m.content === "string" && m.content.includes('"message_id":' + saved.id + ","),
			)
			expect(observation?.content).toContain(
				'"created_at":"' + new Date(saved.created_at).toISOString().replace(/\.\d{3}Z$/, "Z") + '"',
			)
		}
		expect(continuation.messages).toContainEqual({
			role: "assistant",
			content: "Earlier answer",
		})
		expect(chatStore().findMessage(steer.id)?.message.content).toEqual(steer.content)
		expect(JSON.stringify(continuation.messages)).not.toContain("Hidden")
	})
	beforeEach(() => {
		resetTestChatFiles(chatStore())
		vi.clearAllMocks()
		mocks.estimateRequestSafetyTokens.mockReturnValue(0)
		mocks.resolvePlanningContextWindow.mockImplementation(
			(configured: number | undefined, discovered: number | undefined) =>
				(configured && configured > 0 ? configured : discovered) ?? 16384,
		)
		mocks.contextSafetyMargin.mockReturnValue(1)
		mocks.beginAgentWork.mockReturnValue(mocks.finishAgentWork)
		mocks.prepareChatExecutionContext.mockResolvedValue({
			settings: { defaultModel: "model", contextSize: 0, memoryContext: { enabled: false } },
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [{ role: "system", content: "Base context" }],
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
			const parts =
				(
					message.content as {
						parts?: {
							type: string
							text?: string
						}[]
					}
				).parts ?? []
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
			mocks.enqueueSteer(run, {
				messageId: 77,
				createdAt: 1000,
				content: steerContent("no, check the other folder"),
			})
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
		mocks.enqueueSteer(run, { messageId: 7, createdAt: 1000, content: steerContent("start with the API instead") })
		await executeChatRun(run, { messages: [{ role: "user", content: "do the thing" }] })
		expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(1)
		const firstCall = mocks.streamAssistantTurn.mock.calls[0][0] as AssistantTurnInput
		expect(firstCall.messages).toContainEqual({ role: "user", content: "start with the API instead" })
		expect(mocks.splitAssistantMessage).toHaveBeenCalledTimes(1)
		expect(mocks.emitRunSteer).toHaveBeenCalledWith(run, [7], 10)
		expect(mocks.generateChatTitle).toHaveBeenCalledWith({
			store: chatStore(),
			sessionId: "session-1",
			client: {},
			model: "model",
		})
	})
	it("honors a steer that arrives while the final turn is streaming", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.streamAssistantTurn.mockImplementationOnce(() => {
			mocks.enqueueSteer(run, { messageId: 9, createdAt: 1000, content: steerContent("also add a summary") })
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
		expect(secondCall.messages[steerIndex - 1]).toMatchObject({
			role: "assistant",
			content: "final answer",
		})
		expect(mocks.splitAssistantMessage).toHaveBeenCalledTimes(1)
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
	})
	it("does not replace a persistent transcript after the final response has streamed", async () => {
		const { executeChatRun } = await import("./execution")
		const run = persistentRun()
		mocks.prepareChatExecutionContext.mockResolvedValueOnce({
			settings: { defaultModel: "model", contextSize: 16384 },
			effectiveTemperature: undefined,
			cleanMessages: [],
			client: {},
			mcpHandles: [],
			toolContext: {},
			tools: [],
			workspace: "/tmp",
			systemMessages: [{ role: "system", content: "Base context" }],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(16384)
		mocks.streamAssistantTurn.mockResolvedValueOnce({
			emittedContent: "final answer",
			assistantContent: "final answer",
			lastUsageTokens: 900,
			tokenSeq: 0,
			toolCalls: [],
		})
		await executeChatRun(run, { messages: [{ role: "user", content: "do the thing" }] })
		expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		expect(run.acceptingSteers).toBe(false)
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
			systemMessages: [{ role: "system", content: "Base context" }],
		})
		mocks.resolveEffectiveContextWindow.mockReturnValue(undefined)
		mocks.estimateRequestTokens.mockReturnValue(10)
		mocks.estimateRequestSafetyTokens.mockReturnValue(10)
		await executeChatRun(run, { messages: [{ role: "user", content: "hello" }] })
		expect(mocks.contextSafetyMargin).toHaveBeenCalledWith(16384)
		expect(mocks.streamAssistantTurn).toHaveBeenCalledOnce()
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

it("stops at the original one hundred step limit without delivering a queued steer", async () => {
	// This tests the execution cap, not 100 rounds of filesystem-backed context assembly.
	mocks.prepareSystemContext.mockResolvedValue({
		template: { kind: "default", path: "fixture", sha256: "fixture" },
		shortcodes: [],
		render: () => "Base context",
	})
	const { executeChatRun } = await import("./execution")
	let index = 0
	mocks.streamAssistantTurn.mockImplementation(() => {
		const page = ++index
		return Promise.resolve({
			assistantContent: page <= 105 ? "" : "All original messages checked.",
			emittedContent: page <= 105 ? "" : "All original messages checked.",
			tokenSeq: 0,
			toolCalls:
				page <= 105 ? [{ id: `page-${page}`, function: { name: "next_chat_message", arguments: "{}" } }] : [],
		})
	})
	const run = fakeRun()
	mocks.executeToolCalls.mockImplementation(() => {
		if (index === 100)
			run.steeringQueue.push({
				messageId: 900,
				createdAt: 1000,
				content: { version: 2, parts: [{ type: "text", text: "Continue after the limit" }] },
			})
		return Promise.resolve([{ role: "tool", tool_call_id: `page-${index}`, content: `Original message ${index}` }])
	})
	await executeChatRun(run, { messages: [{ role: "user", content: "Check each original message." }] })
	expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(100)
	expect(mocks.finishRun).toHaveBeenCalledWith(run, "error", "tool-call loop exceeded 100 iterations")
	expect(mocks.emitRunError).toHaveBeenCalledWith(run, "tool-call loop exceeded 100 iterations")
	expect(run.steeringQueue).toHaveLength(1)
})

it.each([false, true])(
	"continues for new outcomes and stops unchanged automatic delivery (changed=%s)",
	async (changed) => {
		const runtime = await import("../shortcodes/runtime")
		const { validateRecipe } = await import("../shortcodes/recipes")
		const recipe = validateRecipe("inspect", {
			description: "Inspect",
			has_content: true,
			props: {},
			tool_call: "read_doc",
			tool_call_args: { path: "$content" },
		})
		const execution = vi.spyOn(runtime, "executeShortcode")
		let iterations = 0
		execution.mockImplementation(() =>
			Promise.resolve({
				messages: [{ role: "system", name: "shortcode_receipt", content: "Completed original result." }],
				continue: true,
				continuationKey: changed && iterations > 1 ? "new-outcome" : "same-outcome",
			}),
		)
		mocks.streamAssistantTurn.mockImplementation(async (input: AssistantTurnInput) => {
			iterations++
			const result = await input.onShortcode!({
				recipe,
				revision: "v1",
				raw: "<inspect>tools.md</inspect>",
				content: "tools.md",
				props: {},
				notes: [],
				offset: 0,
			})
			return {
				assistantContent: "Inspection completed.",
				emittedContent: "Inspection completed.",
				tokenSeq: 0,
				toolCalls: [],
				shortcodeMessages: result.messages,
				shortcodeContinue: result.continue,
			}
		})
		const run = fakeRun()
		try {
			await (
				await import("./execution")
			).executeChatRun(run, { messages: [{ role: "user", content: "Inspect the document." }] })
			expect(mocks.streamAssistantTurn).toHaveBeenCalledTimes(changed ? 3 : 2)
			expect(mocks.finishRun).toHaveBeenCalledWith(run, "done")
		} finally {
			execution.mockRestore()
		}
	},
)
