import type { ModelClient } from "../llm/native-request"
import { RuntimeOutputGuard, executableProtocolText } from "../llm/protocol-text"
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
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { responseCall } from "../llm/response-engine.ts"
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
	run: ChatRun
	client: ModelClient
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
	assistantContent: string
	emittedContent: string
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
	let toolCallDeltas: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[] = []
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

	const render = (text: string) => {
		if (!text) return
		emittedContent += text
		emitRunText(input.run, text)
	}
	let outputGuard = new RuntimeOutputGuard()
	const emitFiltered = (text: string) => {
		if (!text) return
		const visible = outputGuard.push(text)
		assistantContent += visible
		render(visible)
	}
	const emitAssistantChunk = (raw: string) => emitFiltered(sourceGuard.push(raw))
	const emitContent = (text: string) => {
		if (!text) return
		emitToken("content", text)
		emitAssistantChunk(thinkWrapper.push("content", text))
	}

	const flushReasoning = () => {
		if (!pendingReasoning) return
		emitToken("reasoning", pendingReasoning)
		emitAssistantChunk(thinkWrapper.push("reasoning", pendingReasoning))
		pendingReasoning = ""
	}
	const request = buildModelRequest(input)
	const releaseSubconcious = input.innerVoice || input.subconsciousModel ? trackSubconciousInference() : undefined

	let streamError: unknown = null
	try {
		const response = streamLoopProtectedChatCompletion(input.client, request, {
			signal: input.signal,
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
			onLoopDetected: () => {
				attempt++
				assistantContent = ""
				emittedContent = ""
				pendingReasoning = ""
				toolCallDeltas = []
				lastUsage = null
				sawFirstToken = false

				sourceGuard = new SourceOutputGuard()
				reasoningBuffer = new ReasoningBuffer()
				thinkWrapper = new ThinkTagWrapper()
				outputGuard = new RuntimeOutputGuard()
				retryRunAttempt(input.run, checkpoint, attempt)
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
				flushReasoning()
				emitContent(reasoningBuffer.push(delta.content))
			}

			if (delta?.tool_calls) {
				flushReasoning()
				for (const toolCall of delta.tool_calls) {
					emitChatActivity(input.run, "tool.call.delta", {
						requestIndex: input.requestIndex,
						callIndex: toolCall.index,
						toolCallId: toolCall.id,
						nameDelta: toolCall.function?.name,
						argumentsDelta: toolCall.function?.arguments,
					})
					toolCallDeltas.push(structuredClone(toolCall))
				}
			}
		}
	} catch (err: unknown) {
		if (err === superseded) {
			// The execution loop will deliver the queued user input before generating again.
		} else if (isAbortError(err)) {
			throw err
		} else streamError = err
	} finally {
		releaseSubconcious?.()
	}

	if (!streamError) {
		flushReasoning()
		emitContent(reasoningBuffer.finish())
	}
	const remaining = sourceGuard.finish()
	emitFiltered(remaining)

	emitChatActivity(input.run, "llm.request.finished", {
		model: input.model,
		requestIndex: input.requestIndex,
		sawFirstToken,
		// `||` is intentional: a 0 token count must map to undefined (omit), which `??` would keep as 0.
		// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- 0 must fall through to undefined; `??` would preserve it
		totalTokens: lastUsage?.totalTokens || undefined,
	})

	const tail = thinkWrapper.finalize()
	if (tail) emitAssistantChunk(tail)

	const trailing = outputGuard.finish()
	assistantContent += trailing
	render(trailing)

	// Recover XML-dialect tool calls the backend could not parse natively — from
	// streamed content, or from a backend parse error whose message carries the
	// raw <tool_call> text.
	let toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[] = responseCall("chat-calls", [
		toolCallDeltas,
	])
	let recoveredParserError = false
	if (toolCalls.length === 0) {
		let recoverySource = assistantContent.includes("<tool_call>") ? assistantContent : ""
		if (!recoverySource && streamError) recoverySource = errorMessage(streamError)
		if (recoverySource.includes("<tool_call>")) {
			const xmlCalls = extractXmlToolCalls(executableProtocolText(recoverySource))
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
	toolCalls = responseCall("first-call", [toolCalls])

	if (lastUsage)
		emitContextUsage(input.run, {
			model: input.model,
			requestIndex: input.requestIndex,
			...lastUsage,
		})

	return {
		assistantContent,
		emittedContent,
		toolCalls,
		lastUsageTokens: lastUsage?.totalTokens ?? 0,
		tokenSeq,
	}
}

function emitContextUsage(run: ChatRun, usage: { model: string; requestIndex: number } & ChatUsageSnapshot) {
	emitRunContextUsage(run, usage)
}
