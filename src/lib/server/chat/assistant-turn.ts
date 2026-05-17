import type OpenAI from "openai"
import { extractXmlToolCalls, stripXmlToolCalls } from "../llm/xml-tool-calls"
import { emitChatActivity, emitRun, maybePersistAssistant, type ChatRun } from "./run-state"
import { ThinkTagWrapper } from "./think-wrapper"
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { reasoningDelta } from "../llm/chat-deltas"

interface ChatChunkUsage {
	total_tokens?: unknown
}

interface ChatChunkWithUsage {
	usage?: ChatChunkUsage
}

const LOOP_RETRY_MARKER = "\n\n[loop detected; retrying response]\n\n"
const LOOP_STOP_MARKER = "\n\n[loop detected; response stopped]\n\n"

export interface AssistantTurnInput {
	run: ChatRun
	client: OpenAI
	model: string
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	tools: OpenAI.Chat.ChatCompletionTool[]
	temperature?: number
	requestIndex: number
	signal: AbortSignal
	tokenSeq: number
	contentPrefix: string
}

export interface AssistantTurnResult {
	assistantContent: string
	emittedContent: string
	toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	lastUsageTokens: number
	tokenSeq: number
}

export async function streamAssistantTurn(input: AssistantTurnInput): Promise<AssistantTurnResult> {
	emitChatActivity(input.run, "llm.request.started", {
		model: input.model,
		requestIndex: input.requestIndex,
		phase: "prefill",
	})
	let assistantContent = ""
	let emittedContent = ""
	let toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[] = []
	let thinkWrapper = new ThinkTagWrapper()
	let sawFirstToken = false
	let lastUsageTokens = 0
	let tokenSeq = input.tokenSeq

	const emitToken = (channel: "reasoning" | "content", text: string) => {
		if (!sawFirstToken) {
			sawFirstToken = true
			emitChatActivity(input.run, "llm.first_token", {
				model: input.model,
				requestIndex: input.requestIndex,
				channel,
				tokenSeq: tokenSeq + 1,
			})
		}
		emitChatActivity(input.run, "llm.token", {
			model: input.model,
			requestIndex: input.requestIndex,
			channel,
			tokenSeq: ++tokenSeq,
			text,
		})
	}

	const emitAssistantChunk = (text: string) => {
		assistantContent += text
		emittedContent += text
		emitRun(input.run, text)
		if (input.run.sessionId) maybePersistAssistant(input.run, input.contentPrefix + emittedContent)
	}

	const response = streamLoopProtectedChatCompletion(input.client, {
		model: input.model,
		messages: input.messages,
		tools: input.tools.length > 0 ? input.tools : undefined,
		stream: true as const,
		stream_options: { include_usage: true },
		temperature: input.temperature,
	}, {
		signal: input.signal,
		onLoopDetected: (_error, _attempt, context) => {
			toolCalls = []
			const tail = thinkWrapper.finalize()
			if (tail) emitAssistantChunk(tail)
			emitAssistantChunk(context.willRetry ? LOOP_RETRY_MARKER : LOOP_STOP_MARKER)
			thinkWrapper = new ThinkTagWrapper()
		},
	})

	for await (const chunk of response) {
		const usage = (chunk as ChatChunkWithUsage).usage
		if (typeof usage?.total_tokens === "number" && usage.total_tokens > 0) lastUsageTokens = usage.total_tokens

		const delta = chunk.choices[0]?.delta
		const reasoning = reasoningDelta(delta)
		if (reasoning) {
			emitToken("reasoning", reasoning)
			emitAssistantChunk(thinkWrapper.push("reasoning", reasoning))
		}

		if (delta?.content) {
			emitToken("content", delta.content)
			emitAssistantChunk(thinkWrapper.push("content", delta.content))
		}

		if (delta?.tool_calls) {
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
					existing.function.arguments = (existing.function.arguments ?? "") + (toolCall.function?.arguments ?? "")
					existing.function.name = existing.function.name ?? toolCall.function?.name
				}
			}
		}
	}

	emitChatActivity(input.run, "llm.request.finished", {
		model: input.model,
		requestIndex: input.requestIndex,
		sawFirstToken,
		totalTokens: lastUsageTokens || undefined,
	})

	const tail = thinkWrapper.finalize()
	if (tail) emitAssistantChunk(tail)

	if (toolCalls.length === 0 && assistantContent.includes("<tool_call>")) {
		const xmlCalls = extractXmlToolCalls(assistantContent)
		if (xmlCalls.length > 0) {
			assistantContent = stripXmlToolCalls(assistantContent)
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

	return { assistantContent, emittedContent, toolCalls, lastUsageTokens, tokenSeq }
}
