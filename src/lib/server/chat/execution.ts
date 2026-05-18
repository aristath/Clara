import type { IncomingChatMessage } from "./messages"
import { queueChatEmbeddingIndex } from "./search"
import { interruptAutonomy } from "../autonomy/service"
import { beginAgentWork } from "../core/agent-busy"
import { wakeScheduler } from "../scheduling/scheduler"
import { normalizeRunMode, type RunMode } from "$lib/run-mode"
import { errorMessage, isAbortError } from "$lib/errors"
import {
	emitChatActivity,
	emitRun,
	finishRun,
	persistAssistant,
	type ChatRun,
} from "./run-state"
import { COMPACT_SENTINEL, ERROR_SENTINEL, compactConversation, estimateTokens } from "./compaction"
import { prepareChatExecutionContext } from "./context"
import { streamAssistantTurn } from "./assistant-turn"
import { executeToolCalls } from "./tool-execution"
import { displayText, normalizeContent } from "$lib/types/chat"

const MAX_TOOL_ITERATIONS = 25

export interface ChatRequestBody {
	messages: IncomingChatMessage[]
	agentId?: string
	temperature?: number
	sessionId?: string
	mode?: RunMode
}

export async function executeChatRun(run: ChatRun, body: ChatRequestBody): Promise<void> {
	interruptAutonomy("User chat started")
	const finishAgentWork = beginAgentWork("chat", run.id)
	const { messages, agentId, temperature } = body
	const runMode = normalizeRunMode(body.mode)
	const signal = run.abort.signal

	try {
		const context = await prepareChatExecutionContext({
			messages,
			agentId,
			temperature,
			runMode,
			signal,
		})
		const {
			settings,
			effectiveTemperature,
			cleanMessages,
			client,
			mcpHandles,
			toolContext,
			tools,
			workspace,
			systemMessages,
		} = context
		const userMessageText = latestUserMessageText(messages)
		if (userMessageText) {
			emitChatActivity(run, "chat.user.message", {
				text: userMessageText,
				messageCount: messages.length,
			})
		}
		emitChatActivity(run, "chat.started", {
			agentId,
			mode: runMode,
			model: settings.defaultModel,
			messageCount: messages.length,
		})

		let currentMessages = [...systemMessages, ...cleanMessages]
		let lastAssistantContent = ""
		let fullAssistantContent = ""
		let lastUsageTokens = 0
		let terminalError: string | null = null
		let tokenSeq = 0

		let iterations = 0
		while (true) {
			if (signal.aborted) {
				emitChatActivity(run, "chat.cancelled")
				finishRun(run, "cancelled")
				return
			}
			if (iterations++ >= MAX_TOOL_ITERATIONS) {
				terminalError = `tool-call loop exceeded ${MAX_TOOL_ITERATIONS} iterations`
				const chunk = `\n${ERROR_SENTINEL}${terminalError}`
				emitRun(run, chunk)
				fullAssistantContent += chunk
				break
			}
			const requestIndex = iterations
			const turn = await streamAssistantTurn({
				run,
				client,
				requestIndex,
				model: settings.defaultModel,
				messages: currentMessages,
				tools,
				temperature: effectiveTemperature,
				signal,
				tokenSeq,
				contentPrefix: fullAssistantContent,
			})
			fullAssistantContent += turn.emittedContent
			tokenSeq = turn.tokenSeq
			if (turn.lastUsageTokens > 0) lastUsageTokens = turn.lastUsageTokens
			if (run.sessionId) persistAssistant(run, fullAssistantContent)

			if (turn.toolCalls.length === 0) {
				lastAssistantContent = turn.assistantContent
				break
			}

			const toolNames = turn.toolCalls.map((toolCall) => toolCall.function?.name).filter(Boolean).join(", ")
			const toolChunk = `\n[calling tools: ${toolNames}]\n`
			emitRun(run, toolChunk)
			fullAssistantContent += toolChunk
			if (run.sessionId) persistAssistant(run, fullAssistantContent)

			currentMessages.push({
				role: "assistant",
				content: turn.assistantContent || null,
				tool_calls: turn.toolCalls.map((toolCall) => ({
					id: toolCall.id!,
					type: "function" as const,
					function: { name: toolCall.function!.name!, arguments: toolCall.function!.arguments ?? "{}" },
				})),
			})
			currentMessages.push(...await executeToolCalls({
				run,
				requestIndex,
				toolCalls: turn.toolCalls,
				workspace,
				toolContext,
				mcpHandles,
			}))
		}

		if (terminalError) {
			if (run.sessionId) persistAssistant(run, fullAssistantContent)
			emitChatActivity(run, "chat.failed", { error: terminalError })
			finishRun(run, "error", terminalError)
			return
		}

		const contextSize = settings.contextSize ?? 0
		if (contextSize > 0) {
			const messagesWithFinal = [...currentMessages, { role: "assistant" as const, content: lastAssistantContent }]
			const tokenCount = lastUsageTokens || estimateTokens(messagesWithFinal)
			if (tokenCount >= contextSize * 0.8) {
				try {
					const compacted = await compactConversation(client, settings.defaultModel, currentMessages, lastAssistantContent, signal)
					const payload = Buffer.from(JSON.stringify(compacted)).toString("base64")
					emitRun(run, `\n${COMPACT_SENTINEL}${payload}\n`)
				} catch (err: unknown) {
					console.error("Context compaction failed:", errorMessage(err))
				}
			}
		}

		if (run.sessionId) persistAssistant(run, fullAssistantContent)
		if (run.sessionId) queueChatEmbeddingIndex()
		emitChatActivity(run, "chat.finished", { status: "done" })
		finishRun(run, "done")
	} catch (err: unknown) {
		if (isAbortError(err) || signal.aborted) {
			if (run.sessionId) persistAssistant(run, run.assistantContent)
			if (run.sessionId) queueChatEmbeddingIndex()
			emitChatActivity(run, "chat.cancelled")
			finishRun(run, "cancelled")
			return
		}
		const message = errorMessage(err)
		const errorChunk = `\n${ERROR_SENTINEL}${message}`
		emitRun(run, errorChunk)
		if (run.sessionId) persistAssistant(run, run.assistantContent)
		if (run.sessionId) queueChatEmbeddingIndex()
		emitChatActivity(run, "chat.failed", { error: message })
		finishRun(run, "error", message)
	} finally {
		finishAgentWork()
		wakeScheduler()
	}
}

function latestUserMessageText(messages: IncomingChatMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		if (message.role !== "user") continue
		return displayText(normalizeContent(message.content))
	}
	return ""
}
