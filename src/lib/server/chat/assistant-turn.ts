import type { ShortcodeExecution, ShortcodePlan } from "../shortcodes/runtime"
import { ShortcodeParser, withoutRuntimeObservations, type ShortcodeInvocation } from "../shortcodes/parser"
import type { RecipeSnapshot } from "../shortcodes/recipes"
import { SourceOutputGuard } from "./source-output"
import { ReasoningBuffer } from "./reasoning-buffer"
import type OpenAI from "openai"
import { errorMessage, isAbortError } from "@clara/shared"
import { extractXmlToolCalls, stripXmlToolCalls } from "../llm/xml-tool-calls"
import {
	emitChatActivity,
	emitRunContextUsage,
	emitRunText,
	beginRunAttempt,
	retryRunAttempt,
	type ChatRun,
} from "./run-state"
import { ThinkTagWrapper } from "./think-wrapper"
import { visibleAssistantContent } from "./assistant-content"
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { reasoningDelta } from "../llm/chat-deltas"
import { buildModelRequest, budgetModelRequest } from "./model-request"
export { completionTokenBudget } from "./model-request"
import { saveContextSnapshot } from "./context-snapshot"
import { chatsDirectory } from "./file-store"
import type { ChatModelRequest } from "@clara/shared"
import { trackSubconciousInference } from "../integrations/subconcious-activity"

interface ChatChunkUsage {
	prompt_tokens?: unknown
	completion_tokens?: unknown
	total_tokens?: unknown
}

interface ChatChunkWithUsage {
	usage?: ChatChunkUsage
}

interface ChatUsageSnapshot {
	promptTokens?: number
	completionTokens?: number
	totalTokens: number
}

export interface AssistantTurnInput {
	innerVoice?: boolean
	/** Track foreground use of the subconscious connection in the activity indicator. */
	subconsciousModel?: boolean
	template?: import("@clara/shared").ContextTemplateSource
	memoryOmissions?: import("./related-memories").MemoryOmission[]
	shortcodes?: readonly RecipeSnapshot[]
	onShortcode?: (
		invocation: ShortcodeInvocation,
		attempt?: number,
		plan?: ShortcodePlan,
	) => Promise<ShortcodeExecution>
	retryMessages?: (observations: OpenAI.Chat.ChatCompletionMessageParam[]) => OpenAI.Chat.ChatCompletionMessageParam[]
	run: ChatRun
	client: OpenAI
	model: string
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	tools: OpenAI.Chat.ChatCompletionTool[]
	temperature?: number
	reasoningEffort?: string
	maxTokens?: number
	contextWindow?: number
	requestIndex: number
	newThought?: boolean
	signal: AbortSignal
	tokenSeq: number
}

export interface AssistantTurnResult {
	shortcodeMessages?: OpenAI.Chat.ChatCompletionMessageParam[]
	shortcodeContinue?: boolean
	contextContent?: string
	assistantContent: string
	emittedContent: string
	hasVisibleContent: boolean
	toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	lastUsageTokens: number
	tokenSeq: number
}

export async function streamAssistantTurn(input: AssistantTurnInput): Promise<AssistantTurnResult> {
	input.signal.throwIfAborted()
	const checkpoint = beginRunAttempt(input.run)
	let attempt = 0
	let pendingReasoning = ""
	const superseded = new Error("Retry superseded by new user input")
	emitChatActivity(input.run, "llm.request.started", {
		model: input.model,
		requestIndex: input.requestIndex,
		phase: "prefill",
	})
	let assistantContent = ""
	let emittedContent = ""
	let toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[] = []
	let thinkWrapper = new ThinkTagWrapper()
	let sourceGuard = new SourceOutputGuard()
	let reasoningBuffer = new ReasoningBuffer()
	let sawFirstToken = false
	let lastUsage: ChatUsageSnapshot | null = null
	let tokenSeq = input.tokenSeq

	const markFirstToken = (channel: "reasoning" | "content") => {
		if (sawFirstToken) return
		sawFirstToken = true
		emitChatActivity(input.run, "llm.first_token", {
			model: input.model,
			requestIndex: input.requestIndex,
			attempt,
			channel,
			tokenSeq: tokenSeq + 1,
		})
	}
	const emitToken = (channel: "reasoning" | "content", text: string) => {
		markFirstToken(channel)
		emitChatActivity(input.run, "llm.token", {
			model: input.model,
			requestIndex: input.requestIndex,
			attempt,
			channel,
			tokenSeq: ++tokenSeq,
			text,
		})
	}

	const shortcodeTasks: Promise<ShortcodeExecution>[] = []
	const render = (text: string) => {
		emittedContent += text
		emitRunText(input.run, text)
	}
	const actions = new Map<string, Promise<ShortcodeExecution>[]>()
	const occurrences = new Map<string, number>()
	const makeParser = (): ShortcodeParser =>
		new ShortcodeParser(
			input.onShortcode ? (input.shortcodes ?? []) : [],
			render,
			(invocation, plan) => {
				const key = JSON.stringify(
					[
						invocation.recipe.name,
						invocation.revision,
						Object.entries(invocation.props).sort(([a], [b]) => a.localeCompare(b)),
						invocation.content,
						invocation.error,
					],
					(_key, value: unknown) =>
						value && typeof value === "object" && !Array.isArray(value)
							? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
							: value,
				)
				const occurrence = occurrences.get(key) ?? 0
				occurrences.set(key, occurrence + 1)
				const earlier = actions.get(key) ?? []
				if (earlier.length > occurrence) return
				const task = input.onShortcode!(invocation, attempt, plan)
				void task.catch(() => undefined)
				earlier.push(task)
				actions.set(key, earlier)
				shortcodeTasks.push(task)
			},
			{
				run: { id: input.run.id, assistantMessageId: input.run.assistantMessageId },
				requestIndex: input.requestIndex,
				generationAttempt: attempt,
			},
		)

	let parser = makeParser()
	try {
		const emitFiltered = async (text: string) => {
			if (!text) return
			assistantContent += text
			await parser.push(text)
		}
		const emitAssistantChunk = (raw: string) => emitFiltered(sourceGuard.push(raw))
		const emitContent = async (text: string) => {
			if (!text) return
			emitToken("content", text)
			await emitAssistantChunk(thinkWrapper.push("content", text))
		}

		const flushReasoning = async () => {
			if (!pendingReasoning) return
			emitToken("reasoning", pendingReasoning)
			await emitAssistantChunk(thinkWrapper.push("reasoning", pendingReasoning))
			pendingReasoning = ""
		}
		const request = buildModelRequest(input)
		const releaseSubconcious = input.innerVoice || input.subconsciousModel ? trackSubconciousInference() : undefined

		let streamError: unknown = null
		try {
			const response = streamLoopProtectedChatCompletion(input.client, request, {
				signal: input.signal,
				retryObservations: async () =>
					(await Promise.all(shortcodeTasks)).flatMap((execution) => execution.messages),
				retryMessages: input.retryMessages,
				onRequest: (request) => {
					if (attempt > 0 && input.run.steeringQueue.length) throw superseded
					budgetModelRequest(request, input)
					if (input.run.sessionId)
						saveContextSnapshot(chatsDirectory(input.run.userId), input.run.sessionId, {
							template: input.template,
							memoryOmissions: input.memoryOmissions,
							source: "sent",
							capturedAt: Date.now(),
							runId: input.run.id,
							requestIndex: input.requestIndex,
							request: JSON.parse(JSON.stringify(request)) as ChatModelRequest,
						})
				},
				onLoopDetected: async () => {
					await parser.finish(false)
					attempt++
					assistantContent = ""
					emittedContent = ""
					pendingReasoning = ""
					toolCalls = []
					lastUsage = null
					sawFirstToken = false
					occurrences.clear()
					sourceGuard = new SourceOutputGuard()
					reasoningBuffer = new ReasoningBuffer()
					thinkWrapper = new ThinkTagWrapper()
					parser = makeParser()
					retryRunAttempt(input.run, checkpoint, attempt)
					await Promise.all(shortcodeTasks)
					input.signal.throwIfAborted()
					if (input.run.steeringQueue.length) throw superseded
				},
			})

			for await (const chunk of response) {
				const usage = (chunk as ChatChunkWithUsage).usage
				if (typeof usage?.total_tokens === "number" && usage.total_tokens > 0) {
					lastUsage = {
						...(typeof usage.prompt_tokens === "number" ? { promptTokens: usage.prompt_tokens } : {}),
						...(typeof usage.completion_tokens === "number"
							? { completionTokens: usage.completion_tokens }
							: {}),
						totalTokens: usage.total_tokens,
					}
				}

				const delta = chunk.choices[0]?.delta
				const reasoning = reasoningDelta(delta)
				if (reasoning) {
					markFirstToken("reasoning")
					pendingReasoning += reasoning
				}

				if (delta?.content) {
					markFirstToken("content")
					await flushReasoning()
					await emitContent(reasoningBuffer.push(delta.content))
				}

				if (delta?.tool_calls) {
					await flushReasoning()
					for (const toolCall of delta.tool_calls) {
						emitChatActivity(input.run, "tool.call.delta", {
							requestIndex: input.requestIndex,
							callIndex: toolCall.index,
							toolCallId: toolCall.id,
							nameDelta: toolCall.function?.name,
							argumentsDelta: toolCall.function?.arguments,
						})
						const existing = toolCalls[toolCall.index]
						if (!existing) {
							toolCalls[toolCall.index] = { ...toolCall }
						} else {
							existing.function = existing.function ?? {}
							existing.function.arguments =
								(existing.function.arguments ?? "") + (toolCall.function?.arguments ?? "")
							existing.function.name = existing.function.name ?? toolCall.function?.name
						}
					}
				}
			}
		} catch (err: unknown) {
			if (err === superseded) {
				// The execution loop will deliver the queued user input before generating again.
			} else if (isAbortError(err)) {
				await parser.finish(false)
				await Promise.allSettled(shortcodeTasks)
				throw err
			} else streamError = err
		} finally {
			releaseSubconcious?.()
		}

		if (!streamError) {
			await flushReasoning()
			await emitContent(reasoningBuffer.finish())
		}
		const remaining = sourceGuard.finish()
		await emitFiltered(remaining)

		emitChatActivity(input.run, "llm.request.finished", {
			model: input.model,
			requestIndex: input.requestIndex,
			sawFirstToken,
			// `||` is intentional: a 0 token count must map to undefined (omit), which `??` would keep as 0.
			// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- 0 must fall through to undefined; `??` would preserve it
			totalTokens: lastUsage?.totalTokens || undefined,
		})

		const tail = thinkWrapper.finalize()
		if (tail) await emitAssistantChunk(tail)
		await parser.finish(!streamError && !input.signal.aborted)
		const shortcodeExecutions = await Promise.all(shortcodeTasks)
		const shortcodeMessages = shortcodeExecutions.flatMap((execution) => execution.messages)
		assistantContent = parser.sourceText

		// Recover XML-dialect tool calls the backend could not parse natively — from
		// streamed content, or from a backend parse error whose message carries the
		// raw <tool_call> text.
		let recoveredParserError = false
		if (toolCalls.length === 0) {
			let recoverySource = assistantContent.includes("<tool_call>") ? assistantContent : ""
			if (!recoverySource && streamError) {
				const errorParser = new ShortcodeParser(
					[],
					() => undefined,
					() => undefined,
				)
				try {
					await errorParser.push(errorMessage(streamError))
					await errorParser.finish(false)
					recoverySource = errorParser.sourceText
				} finally {
					await errorParser.close()
				}
			}
			if (recoverySource.includes("<tool_call>")) {
				const xmlCalls = extractXmlToolCalls(withoutRuntimeObservations(recoverySource))
				if (xmlCalls.length > 0) {
					recoveredParserError = Boolean(streamError) && !assistantContent.includes("<tool_call>")
					if (assistantContent.includes("<tool_call>")) assistantContent = stripXmlToolCalls(assistantContent)
					for (let i = 0; i < xmlCalls.length; i++) {
						toolCalls[i] = {
							index: i,
							id: xmlCalls[i].id,
							type: "function",
							function: { name: xmlCalls[i].name, arguments: xmlCalls[i].arguments },
						}
					}
				}
			}
		}
		// eslint-disable-next-line @typescript-eslint/only-throw-error -- rethrows the exact value caught from the stream (typed unknown); wrapping it would change the error identity callers depend on
		if (streamError && !recoveredParserError) throw streamError
		// Backends are instructed not to batch calls, but enforce the invariant here as
		// well so XML recovery or a non-conforming provider cannot bypass it.
		toolCalls = toolCalls
			.filter((call) => call?.function?.name)
			.sort((a, b) => a.index - b.index)
			.slice(0, 1)

		if (lastUsage)
			emitContextUsage(input.run, {
				model: input.model,
				requestIndex: input.requestIndex,
				...lastUsage,
			})

		return {
			shortcodeMessages,
			shortcodeContinue: shortcodeExecutions.some((execution) => execution.continue),
			contextContent: shortcodeMessages.length ? emittedContent : assistantContent,
			assistantContent,
			emittedContent,
			hasVisibleContent: visibleAssistantContent(emittedContent).length > 0,
			toolCalls,
			lastUsageTokens: lastUsage?.totalTokens ?? 0,
			tokenSeq,
		}
	} finally {
		await parser.close()
	}
}

function emitContextUsage(run: ChatRun, usage: { model: string; requestIndex: number } & ChatUsageSnapshot) {
	emitRunContextUsage(run, usage)
}
