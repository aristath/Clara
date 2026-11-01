import { beforeEach, describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { LoopProtectedChatOptions } from "../llm/loop-protected-chat"
import type { LLMOutputLoopError } from "../llm/repetition-guard"
import type { ChatRun } from "./run-state"

const mocks = vi.hoisted(() => ({
	saveContextSnapshot: vi.fn(),
	emitChatActivity: vi.fn(),
	emitRunContextUsage: vi.fn(),
	emitRunText: vi.fn(),
	emitRunNotice: vi.fn(),
	beginRunAttempt: vi.fn(() => 0),
	retryRunAttempt: vi.fn(),
	streamLoopProtectedChatCompletion: vi.fn(),
}))

vi.mock("./context-snapshot", () => ({ saveContextSnapshot: mocks.saveContextSnapshot }))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
	emitRunContextUsage: mocks.emitRunContextUsage,
	emitRunText: mocks.emitRunText,
	emitRunNotice: mocks.emitRunNotice,
	beginRunAttempt: mocks.beginRunAttempt,
	retryRunAttempt: mocks.retryRunAttempt,
}))

vi.mock("../llm/loop-protected-chat", () => ({
	streamLoopProtectedChatCompletion: mocks.streamLoopProtectedChatCompletion,
}))

function fakeRun(sessionId = ""): ChatRun {
	return {
		userId: "user-1",
		id: "run-1",
		sessionId,
		assistantMessageId: sessionId ? 1 : 0,
		assistantMessageCreatedAt: 1000,
		rootAssistantMessageId: sessionId ? 1 : 0,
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

function chunkStream(chunks: unknown[]) {
	return {
		async *[Symbol.asyncIterator]() {
			await Promise.resolve()
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("streamAssistantTurn", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})
	it.each(["detection", "request"])("yields to queued user input at the %s boundary", async (boundary) => {
		const run = fakeRun()
		mocks.streamLoopProtectedChatCompletion.mockImplementation(
			(_client: unknown, _request: unknown, options: LoopProtectedChatOptions) => ({
				async *[Symbol.asyncIterator]() {
					yield { choices: [{ delta: { reasoning_content: "Failed thought" } }] }
					const steer = () =>
						run.steeringQueue.push({
							messageId: 2,
							createdAt: 1000,
							content: { version: 1, parts: [{ type: "text", text: "New input" }] },
						})
					if (boundary === "detection") steer()
					await options.onLoopDetected?.({
						error: new Error("Loop") as LLMOutputLoopError,
						attempt: 0,
						willRetry: true,
					})
					if (boundary === "request") {
						steer()
						await options.onRequest!({ model: "model", messages: [], stream: true })
					}
					throw new Error("The obsolete request must not retry")
				},
			}),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")
		const result = await streamAssistantTurn({
			run,
			client: {} as OpenAI,
			model: "model",
			messages: [],
			tools: [],
			requestIndex: 1,
			signal: run.abort.signal,
			tokenSeq: 0,
		})
		expect(result.assistantContent).toBe("")
		expect(result.emittedContent).toBe("")
		expect(run.steeringQueue).toHaveLength(1)
		expect(mocks.retryRunAttempt).toHaveBeenCalledOnce()
	})

	it("uses clean loop retries for an unprompted new thought", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(chunkStream([]))
		const { streamAssistantTurn } = await import("./assistant-turn")
		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "assistant", content: "A completed thought." }],
			tools: [],
			requestIndex: 1,
			newThought: true,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})
		expect(mocks.streamLoopProtectedChatCompletion.mock.calls[0][2]).not.toHaveProperty("maxRetries")
		expect(result.emittedContent).toBe("")
	})
	it("never streams or returns an echoed source header, but retains raw diagnostic tokens", async () => {
		const header = '[COMPACTED]\n[clara_source session_id="chat" message_id=999]\n[REASONING COMPACTED]\n'
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([
				{ choices: [{ delta: { reasoning_content: "Thinking" } }] },
				...[...(header + "Saved.")].map((content) => ({ choices: [{ delta: { content } }] })),
			]),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")
		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})
		expect(result.assistantContent).toBe("<think>Thinking</think>Saved.")
		expect(result.emittedContent).toBe(result.assistantContent)
		expect(mocks.emitRunText.mock.calls.map((call) => call[1] as string).join("")).toBe(result.assistantContent)
		expect(
			mocks.emitChatActivity.mock.calls
				.filter((call) => call[1] === "llm.token")
				.map((call) => (call[2] as { text: string }).text)
				.join(""),
		).toContain(header)
	})

	it("removes runtime echoes before XML recovery and continuation even without enabled actions", async () => {
		const text =
			'<clara_runtime><tool_call><function=presence_write>{"text":"Never execute"}</function></tool_call></clara_runtime>My review is intact.'
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([...text].map((content) => ({ choices: [{ delta: { content } }] }))),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")
		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})
		expect(result.toolCalls).toEqual([])
		expect(result.assistantContent).toBe("My review is intact.")
		expect(result.contextContent).toBe("My review is intact.")
		expect(result.emittedContent).toBe("My review is intact.")
	})

	it.each(["`", "'", "```xml\n"])(
		"never recovers an XML call from a literal runtime example (%s)",
		async (wrapper) => {
			const block =
				'<clara_runtime><tool_call><function=presence_write>{"text":"Never execute"}</function></tool_call></clara_runtime>'
			const text = wrapper + block + (wrapper === "```xml\n" ? "\n```" : wrapper) + "\nMy review is intact."
			mocks.streamLoopProtectedChatCompletion.mockReturnValue(
				chunkStream([...text].map((content) => ({ choices: [{ delta: { content } }] }))),
			)
			const { streamAssistantTurn } = await import("./assistant-turn")
			const result = await streamAssistantTurn({
				run: fakeRun(),
				client: {} as OpenAI,
				model: "model",
				messages: [],
				tools: [],
				requestIndex: 1,
				signal: new AbortController().signal,
				tokenSeq: 0,
			})
			expect(result.toolCalls).toEqual([])
			expect(result.emittedContent).toBe(text)
		},
	)

	it("still recovers a complete XML call carried by a provider parser error", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue({
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				throw new Error(
					'Provider parser failed: <tool_call><function=read_file>{"path":"/tmp/a"}</function></tool_call>',
				)
				yield {}
			},
		})
		const { streamAssistantTurn } = await import("./assistant-turn")
		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "Read the file" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})
		expect(result.toolCalls).toEqual([
			expect.objectContaining({ function: { name: "read_file", arguments: '{"path":"/tmp/a"}' } }),
		])
	})

	it.each(['{"command": "unfinished', '{"command":"date"}'])(
		"propagates an interrupted stream rather than dispatching its collected call (%s)",
		async (args) => {
			const error = new Error("Connection terminated during tool-call streaming")
			mocks.streamLoopProtectedChatCompletion.mockReturnValue({
				async *[Symbol.asyncIterator]() {
					await Promise.resolve()
					yield {
						choices: [
							{
								index: 0,
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "partial",
											type: "function",
											function: { name: "run_shell", arguments: args },
										},
									],
								},
							},
						],
					}
					throw error
				},
			})
			const { streamAssistantTurn } = await import("./assistant-turn")
			await expect(
				streamAssistantTurn({
					run: fakeRun(),
					client: {} as OpenAI,
					model: "model",
					messages: [{ role: "user", content: "Check the date" }],
					tools: [],
					requestIndex: 1,
					signal: new AbortController().signal,
					tokenSeq: 0,
				}),
			).rejects.toBe(error)
		},
	)

	it("caps the default completion budget to the selected model context", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(chunkStream([]))
		const { completionTokenBudget, streamAssistantTurn } = await import("./assistant-turn")
		const messages = [{ role: "user" as const, content: "x".repeat(7_000) }]
		const tools = [
			{
				type: "function" as const,
				function: { name: "lookup", description: "y".repeat(3_500), parameters: { type: "object" } },
			},
		]
		const expected = completionTokenBudget({ messages, tools, contextWindow: 65_536 })

		await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages,
			tools,
			contextWindow: 65_536,
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})

		expect(expected).toBeLessThan(64_000)
		expect(mocks.streamLoopProtectedChatCompletion.mock.calls[0][1]).toMatchObject({ max_tokens: expected })
		expect(mocks.streamLoopProtectedChatCompletion.mock.calls[0][1]).toMatchObject({ parallel_tool_calls: false })
	})

	it("renders provider thinking deltas as think blocks", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([
				{ choices: [{ index: 0, delta: { thinking: "ponder" } }] },
				{ choices: [{ index: 0, delta: { content: "answer" } }] },
			]),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")

		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})

		expect(result.emittedContent).toBe("<think>ponder</think>answer")
		expect(result.hasVisibleContent).toBe(true)
		expect(mocks.emitRunText.mock.calls.map((call: unknown[]) => call[1] as string).join("")).toBe(
			"<think>ponder</think>answer",
		)
	})

	it("does not count reasoning as visible assistant content", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([{ choices: [{ index: 0, delta: { reasoning: "still planning" } }] }]),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")

		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})

		expect(result.emittedContent).toBe("<think>still planning</think>")
		expect(result.hasVisibleContent).toBe(false)
	})
	it.each(["<think>ponder</think>answer", "<think>unfinished thought", "Use `<think>` in a code example."])(
		"preserves successful raw thinking and literal Markdown: %s",
		async (text) => {
			mocks.streamLoopProtectedChatCompletion.mockReturnValue(
				chunkStream([...text].map((content) => ({ choices: [{ index: 0, delta: { content } }] }))),
			)
			const { streamAssistantTurn } = await import("./assistant-turn")
			const result = await streamAssistantTurn({
				run: fakeRun(),
				client: {} as OpenAI,
				model: "model",
				messages: [],
				tools: [],
				requestIndex: 1,
				signal: new AbortController().signal,
				tokenSeq: 0,
			})
			expect(result.emittedContent).toBe(text)
			expect(result.assistantContent).toBe(text)
		},
	)

	it("does not flush failed local prose when saving the rollback throws", async () => {
		mocks.retryRunAttempt.mockImplementationOnce(() => {
			throw new Error("disk write failed")
		})
		mocks.streamLoopProtectedChatCompletion.mockImplementation(
			(_client, _request, options: LoopProtectedChatOptions) => ({
				async *[Symbol.asyncIterator]() {
					yield { choices: [{ delta: { content: "FAILED RESPONSE" } }] }
					await options.onLoopDetected!({
						error: new Error("Loop") as LLMOutputLoopError,
						attempt: 0,
						willRetry: true,
					})
				},
			}),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")
		await expect(
			streamAssistantTurn({
				run: fakeRun(),
				client: {} as OpenAI,
				model: "model",
				messages: [],
				tools: [],
				requestIndex: 1,
				signal: new AbortController().signal,
				tokenSeq: 0,
			}),
		).rejects.toThrow("disk write failed")
		// Prose streamed before detection may be replaced; it must never be re-emitted after the failed save.
		expect(mocks.emitRunText.mock.calls.map((call) => call[1] as string)).toEqual(["FAILED RESPONSE"])
	})

	it("executes only the first call when a backend ignores parallel_tool_calls", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([
				{
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{ index: 0, id: "first", function: { name: "first_tool", arguments: "{}" } },
									{ index: 1, id: "second", function: { name: "second_tool", arguments: "{}" } },
								],
							},
						},
					],
				},
			]),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")

		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})

		expect(result.toolCalls).toHaveLength(1)
		expect(result.toolCalls[0]?.function?.name).toBe("first_tool")
	})

	it("discards looping reasoning before publication and resets the failed attempt", async () => {
		mocks.streamLoopProtectedChatCompletion.mockImplementation(
			(_client: unknown, _params: unknown, options: LoopProtectedChatOptions) => {
				return {
					async *[Symbol.asyncIterator]() {
						yield { choices: [{ index: 0, delta: { reasoning_content: "looping" } }] }
						await options.onLoopDetected?.({
							error: new Error("loop") as unknown as LLMOutputLoopError,
							attempt: 0,
							willRetry: true,
						})
						yield { choices: [{ index: 0, delta: { content: "recovered" } }] }
					},
				}
			},
		)
		const { streamAssistantTurn } = await import("./assistant-turn")
		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})

		expect(result.emittedContent).toBe("recovered")
		expect(result.assistantContent).toBe("recovered")
		expect(mocks.retryRunAttempt).toHaveBeenCalledWith(expect.anything(), 0, 1)
		expect(mocks.emitRunText.mock.calls.flat().join(" ")).not.toContain("looping")
	})

	it("passes each persistent assistant chunk to the durable run stream", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([{ choices: [{ index: 0, delta: { content: "hello" } }] }]),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")
		const run = fakeRun("session-1")

		await streamAssistantTurn({
			run,
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})

		expect(mocks.emitRunText).toHaveBeenCalledWith(run, "hello")
	})

	it("emits context usage metadata without adding it to assistant content", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([
				{ choices: [{ index: 0, delta: { content: "ok" } }] },
				{ choices: [], usage: { prompt_tokens: 17, completion_tokens: 2, total_tokens: 19 } },
			]),
		)
		const { streamAssistantTurn } = await import("./assistant-turn")
		const run = fakeRun()

		const result = await streamAssistantTurn({
			run,
			client: {} as OpenAI,
			model: "qwen",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})

		expect(result.emittedContent).toBe("ok")
		expect(result.lastUsageTokens).toBe(19)
		expect(mocks.emitRunText.mock.calls.map((call: unknown[]) => call[1] as string).join("")).toBe("ok")
		expect(mocks.emitRunContextUsage).toHaveBeenCalledWith(run, {
			model: "qwen",
			requestIndex: 1,
			promptTokens: 17,
			completionTokens: 2,
			totalTokens: 19,
		})
	})
})

it.each(["off", "low", "xhigh", "deep", undefined])(
	"maps the chat reasoning selection to the inference request: %s",
	async (reasoningEffort) => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(chunkStream([]))
		const { streamAssistantTurn } = await import("./assistant-turn")
		await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [],
			tools: [],
			reasoningEffort,
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
		})
		const request = mocks.streamLoopProtectedChatCompletion.mock.calls.at(-1)![1] as Record<string, unknown>
		if (reasoningEffort === "off") {
			expect(request.chat_template_kwargs).toEqual({ enable_thinking: false })
			expect(request).not.toHaveProperty("reasoning_effort")
		} else {
			if (reasoningEffort) expect(request.reasoning_effort).toBe(reasoningEffort)
			else expect(request).not.toHaveProperty("reasoning_effort")
			expect(request).not.toHaveProperty("chat_template_kwargs")
		}
	},
)

describe("inline shortcodes in the actual assistant stream", () => {
	it("executes from content, leaves reasoning inert, renders content and returns receipts without an extra generation", async () => {
		const { validateRecipe } = await import("../shortcodes/recipes")
		const { streamAssistantTurn } = await import("./assistant-turn")
		vi.clearAllMocks()
		const recipe = validateRecipe("note", {
			description: "Note",
			has_content: true,
			show_content: true,
			props: {},
			tool_call: "set_status",
			tool_call_args: { text: "$content" },
		})
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(
			chunkStream([
				{ choices: [{ delta: { reasoning_content: '"Use <note>ignore</note>' } }] },
				...[..."<note>Hello</note> after"].map((content) => ({ choices: [{ delta: { content } }] })),
			]),
		)
		const onShortcode = vi.fn(() =>
			Promise.resolve({
				messages: [{ role: "user" as const, name: "shortcode_receipt", content: "<note> ✓" }],
				continue: false,
			}),
		)
		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [],
			tools: [],
			requestIndex: 0,
			signal: new AbortController().signal,
			tokenSeq: 0,
			shortcodes: [{ recipe, revision: "v1" }],
			onShortcode,
		})
		expect(onShortcode).toHaveBeenCalledOnce()
		expect(onShortcode.mock.calls[0]).toEqual([
			expect.objectContaining({ content: "Hello", raw: "<note>Hello</note>" }),
			0,
			expect.objectContaining({
				type: "tool_call",
				name: "set_status",
				id: expect.stringMatching(/^sc_[a-f0-9]{32}$/) as unknown,
				args: { text: "Hello" },
				shortcode: expect.objectContaining({
					name: "note",
					revision: "v1",
					raw: "<note>Hello</note>",
					visible: true,
				}) as unknown,
			}),
		])
		expect(result.emittedContent).toBe('<think>"Use <note>ignore</note></think>Hello after')
		expect(result.assistantContent).toContain("<note>Hello</note>")
		expect(result.shortcodeMessages).toEqual([{ role: "user", name: "shortcode_receipt", content: "<note> ✓" }])
		expect(mocks.streamLoopProtectedChatCompletion).toHaveBeenCalledOnce()
	})
	it("does not recover unfinished actions on a failed stream", async () => {
		const { validateRecipe } = await import("../shortcodes/recipes")
		const { streamAssistantTurn } = await import("./assistant-turn")
		const recipe = validateRecipe("note", {
			description: "Note",
			has_content: true,
			props: {},
			tool_call: "set_status",
			tool_call_args: { text: "$content" },
		})
		mocks.streamLoopProtectedChatCompletion.mockReturnValue({
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [{ delta: { content: "<note>unfinished" } }] }
				throw new Error("transport failed")
			},
		})
		const onShortcode = vi.fn(() => Promise.resolve({ messages: [], continue: false }))
		await expect(
			streamAssistantTurn({
				run: fakeRun(),
				client: {} as OpenAI,
				model: "model",
				messages: [],
				tools: [],
				requestIndex: 0,
				signal: new AbortController().signal,
				tokenSeq: 0,
				shortcodes: [{ recipe, revision: "v1" }],
				onShortcode,
			}),
		).rejects.toThrow("transport failed")
		expect(onShortcode).not.toHaveBeenCalled()
	})
})

it("wires the persistent assistant request boundary to the chat's complete latest snapshot", async () => {
	const { streamAssistantTurn } = await import("./assistant-turn")
	const actual = {
		model: "model",
		stream: true as const,
		messages: [{ role: "system" as const, content: "Normalized instructions and runtime additions" }],
		tools: [],
	}
	mocks.streamLoopProtectedChatCompletion.mockImplementation(
		(_client: unknown, _request: unknown, options: LoopProtectedChatOptions) => {
			void options.onRequest!(actual)
			return chunkStream([])
		},
	)
	await streamAssistantTurn({
		run: fakeRun("chat"),
		client: {} as OpenAI,
		model: "model",
		messages: [],
		tools: [],
		requestIndex: 3,
		signal: new AbortController().signal,
		tokenSeq: 0,
	})
	expect(mocks.saveContextSnapshot).toHaveBeenCalledWith(
		expect.stringMatching(/users\/user-1\/chats$/),
		"chat",
		expect.objectContaining({ source: "sent", runId: "run-1", requestIndex: 3, request: actual }),
	)
})

it("lets a foreground subconscious chat reach the router while other subconscious work is active", async () => {
	vi.clearAllMocks()
	const { trackSubconciousInference, subconciousActive } = await import("../integrations/subconcious-activity")
	const { streamAssistantTurn } = await import("./assistant-turn")
	mocks.streamLoopProtectedChatCompletion.mockReturnValue(
		chunkStream([{ choices: [{ delta: { content: "Fixture reply" } }] }]),
	)
	const release = trackSubconciousInference()
	try {
		const turn = streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "subconcious",
			messages: [],
			tools: [],
			requestIndex: 0,
			signal: new AbortController().signal,
			tokenSeq: 0,
			subconsciousModel: true,
		})
		await Promise.resolve()
		expect(mocks.streamLoopProtectedChatCompletion).toHaveBeenCalledOnce()
		release()
		expect((await turn).emittedContent).toBe("Fixture reply")
		expect(subconciousActive()).toBe(false)
	} finally {
		release()
	}
})
it("does not start cancelled subconscious inference and releases activity on opening errors", async () => {
	vi.clearAllMocks()
	const { trackSubconciousInference, subconciousActive } = await import("../integrations/subconcious-activity")
	const { streamAssistantTurn } = await import("./assistant-turn")
	const release = trackSubconciousInference()
	const controller = new AbortController()
	const input = {
		run: fakeRun(),
		client: {} as OpenAI,
		model: "subconcious",
		messages: [],
		tools: [],
		requestIndex: 0,
		signal: controller.signal,
		tokenSeq: 0,
		subconsciousModel: true,
	}
	try {
		controller.abort(new Error("Cancelled"))
		await expect(streamAssistantTurn(input)).rejects.toThrow("Cancelled")
		expect(mocks.streamLoopProtectedChatCompletion).not.toHaveBeenCalled()
	} finally {
		release()
	}
	mocks.streamLoopProtectedChatCompletion.mockImplementationOnce(() => {
		throw new Error("Fixture opening error")
	})
	await expect(streamAssistantTurn({ ...input, signal: new AbortController().signal })).rejects.toThrow(
		"Fixture opening error",
	)
	expect(subconciousActive()).toBe(false)
})

it.each([false, true])(
	"executes a repeated retry action once while allowing a new action after reasoning-only failure (prior=%s)",
	async (prior) => {
		const { validateRecipe } = await import("../shortcodes/recipes")
		const { streamAssistantTurn } = await import("./assistant-turn")
		const recipe = validateRecipe("note", {
			description: "Note",
			has_content: true,
			show_content: true,
			props: {},
			tool_call: "set_status",
			tool_call_args: { text: "$content" },
		})
		const onShortcode = vi.fn((invocation: import("../shortcodes/parser").ShortcodeInvocation) =>
			Promise.resolve({ messages: [], continue: !invocation.error }),
		)
		mocks.streamLoopProtectedChatCompletion.mockImplementation(
			(_client: unknown, _params: unknown, options: LoopProtectedChatOptions) => ({
				async *[Symbol.asyncIterator]() {
					yield {
						choices: [
							{
								index: 0,
								delta: prior
									? { content: "<note>Hello</note>" }
									: { reasoning_content: "A looping private thought" },
							},
						],
					}
					await options.onLoopDetected?.({
						error: new Error("loop") as LLMOutputLoopError,
						attempt: 0,
						willRetry: true,
					})
					yield { choices: [{ index: 0, delta: { content: "<note>Hello</note>" } }] }
				},
			}),
		)
		await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [],
			tools: [],
			requestIndex: 0,
			signal: new AbortController().signal,
			tokenSeq: 0,
			shortcodes: [{ recipe, revision: "v1" }],
			onShortcode,
		})
		expect(onShortcode.mock.calls.filter(([invocation]) => !invocation.error)).toHaveLength(1)
		expect(onShortcode).toHaveBeenCalledOnce()
		expect(onShortcode.mock.calls[0][0].error).toBeUndefined()
	},
)
