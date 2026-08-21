import type { IncomingChatMessage } from "./messages"
import { toWireMessages } from "./messages"
import { queueChatEmbeddingIndex } from "./search"
import { interruptAutonomy } from "../autonomy/service"
import { beginAgentWork } from "../core/agent-busy"
import { wakeScheduler } from "../scheduling/scheduler"
import { classifyToolIntent, errorMessage, isAbortError, normalizeToolIntentGuard } from "@clara/shared"
import {
	drainSteeringQueue,
	emitChatActivity,
	emitRunCompact,
	emitRunError,
	emitRunSteer,
	emitRunText,
	finishRun,
	persistAssistant,
	splitAssistantMessage,
	type ChatRun,
} from "./run-state"
import { compactConversation, estimateTokens } from "./compaction"
import { prepareChatExecutionContext } from "./context"
import { streamAssistantTurn } from "./assistant-turn"
import { executeToolCalls } from "./tool-execution"
import { displayText, normalizeContent } from "$lib/types/chat"

const MAX_TOOL_ITERATIONS = 100
const MAX_TOOL_INTENT_CORRECTIONS = 2

export interface ChatRequestBody {
	messages: IncomingChatMessage[]
	agentId?: string
	skillId?: string
	temperature?: number
	maxTokens?: number
	sessionId?: string
}

export async function executeChatRun(run: ChatRun, body: ChatRequestBody): Promise<void> {
	interruptAutonomy("User chat started")
	const finishAgentWork = beginAgentWork("chat", run.id)
	const { messages, agentId, temperature, maxTokens } = body
	const signal = run.abort.signal

	try {
		const context = await prepareChatExecutionContext({
			messages,
			agentId,
			skillId: body.skillId,
			temperature,
			signal,
		})
		const {
			settings,
			effectiveTemperature,
			cleanMessages,
			client,
			mcpHandles,
			toolContext,
			toolPermissionScope,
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
			skillId: body.skillId,
			model: settings.defaultModel,
			messageCount: messages.length,
		})

		const currentMessages = [...systemMessages, ...cleanMessages]
		let lastAssistantContent = ""
		let fullAssistantContent = ""
		let lastUsageTokens = 0
		let terminalError: string | null = null
		let tokenSeq = 0
		let toolIntentCorrections = 0
		let executedToolCalls = false
		const toolIntentGuard = normalizeToolIntentGuard(settings.toolIntentGuard)
		if (toolIntentGuard.enabled && userMessageText) {
			const preTurnIntent = classifyToolIntent(userMessageText, toolIntentGuard.preTurnPhrases)
			if (preTurnIntent.matched) {
				currentMessages.push({
					role: "user",
					content: preTurnNotice(preTurnIntent.matches),
				})
				emitChatActivity(run, "tool_intent_guard.pre_turn", {
					matches: preTurnIntent.matches,
				})
			}
		}

		let iterations = 0
		while (true) {
			if (signal.aborted) {
				emitChatActivity(run, "chat.cancelled")
				finishRun(run, "cancelled")
				return
			}
			if (iterations++ >= MAX_TOOL_ITERATIONS) {
				terminalError = `tool-call loop exceeded ${MAX_TOOL_ITERATIONS} iterations`
				emitRunError(run, terminalError)
				break
			}
			// Steer messages queued while the previous turn was in flight are injected
			// here, at the step boundary, so the next LLM call sees them. Splitting the
			// assistant message keeps transcript order: pre-steer text stays on the old
			// row, the steer's user message lands between, and the continuation streams
			// into the fresh row. The iteration cap is checked first so a steer queued on
			// the final allowed iteration stays queued (deferred) instead of being
			// "delivered" into a run that then errors out.
			const steered = drainSteeringQueue(run)
			if (steered.length > 0) {
				const steeredWireMessages = (
					await Promise.all(
						steered.map((entry) =>
							toWireMessages({ role: "user", content: entry.content }, { model: settings.defaultModel }),
						),
					)
				).flat()
				currentMessages.push(...steeredWireMessages)
				const newAssistantMessageId = splitAssistantMessage(run)
				fullAssistantContent = ""
				lastAssistantContent = ""
				emitRunSteer(
					run,
					steered.map((entry) => entry.messageId),
					newAssistantMessageId,
				)
				emitChatActivity(run, "chat.steer", {
					deliveredIds: steered.map((entry) => entry.messageId),
					requestIndex: iterations,
				})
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
				maxTokens,
				signal,
				tokenSeq,
				contentPrefix: fullAssistantContent,
			})
			fullAssistantContent += turn.emittedContent
			tokenSeq = turn.tokenSeq
			if (turn.lastUsageTokens > 0) lastUsageTokens = turn.lastUsageTokens
			if (run.sessionId) persistAssistant(run, fullAssistantContent)

			if (turn.toolCalls.length === 0) {
				// A steer that arrived while this final turn was streaming is honored in the
				// same run: loop back so the top-of-loop drain injects it before the next call.
				// Keep this turn's text in the LLM context — the continuation call must see
				// what Clara just wrote, not just the steer.
				if (run.steeringQueue.length > 0) {
					currentMessages.push({ role: "assistant", content: turn.assistantContent || null })
					continue
				}
				if (toolIntentGuard.enabled && !executedToolCalls) {
					const postTurnIntent = classifyToolIntent(turn.assistantContent, toolIntentGuard.postTurnPhrases)
					if (postTurnIntent.matched) {
						if (toolIntentCorrections >= MAX_TOOL_INTENT_CORRECTIONS) {
							terminalError = `tool-intent guard could not resolve missing tool call after ${MAX_TOOL_INTENT_CORRECTIONS} correction attempts`
							emitRunError(run, terminalError)
							break
						}
						toolIntentCorrections++
						currentMessages.push({
							role: "assistant",
							content: turn.assistantContent || null,
						})
						currentMessages.push({
							role: "user",
							content: postTurnNotice(postTurnIntent.matches),
						})
						emitChatActivity(run, "tool_intent_guard.post_turn", {
							requestIndex,
							matches: postTurnIntent.matches,
							correction: toolIntentCorrections,
						})
						continue
					}
				}
				lastAssistantContent = turn.assistantContent
				run.acceptingSteers = false
				break
			}

			executedToolCalls = true
			for (const toolCall of turn.toolCalls) {
				run.toolParts.push({
					type: "tool_call",
					id: toolCall.id!,
					name: toolCall.function!.name!,
					args: toolCall.function!.arguments ?? "{}",
				})
			}
			currentMessages.push({
				role: "assistant",
				content: turn.assistantContent || null,
				tool_calls: turn.toolCalls.map((toolCall) => ({
					id: toolCall.id!,
					type: "function" as const,
					function: { name: toolCall.function!.name!, arguments: toolCall.function!.arguments ?? "{}" },
				})),
			})
			const toolResultMessages = await executeToolCalls({
				run,
				requestIndex,
				toolCalls: turn.toolCalls,
				workspace,
				toolContext,
				toolPermissionScope,
				mcpHandles,
				onTrace: (chunk) => {
					emitRunText(run, chunk)
					fullAssistantContent += chunk
					if (run.sessionId) persistAssistant(run, fullAssistantContent)
				},
			})
			const toolNameById = new Map(turn.toolCalls.map((toolCall) => [toolCall.id, toolCall.function?.name]))
			for (const toolMessage of toolResultMessages) {
				run.toolParts.push({
					type: "tool_result",
					id: toolMessage.tool_call_id,
					name: toolNameById.get(toolMessage.tool_call_id) ?? "tool",
					result: typeof toolMessage.content === "string" ? toolMessage.content : "",
				})
			}
			currentMessages.push(...toolResultMessages)
			if (run.sessionId) persistAssistant(run, fullAssistantContent)
		}

		if (terminalError) {
			if (run.sessionId) persistAssistant(run, fullAssistantContent)
			emitChatActivity(run, "chat.failed", { error: terminalError })
			finishRun(run, "error", terminalError)
			return
		}

		const contextSize = settings.contextSize ?? 0
		if (contextSize > 0) {
			const messagesWithFinal = [
				...currentMessages,
				{ role: "assistant" as const, content: lastAssistantContent },
			]
			const tokenCount = lastUsageTokens || estimateTokens(messagesWithFinal)
			if (tokenCount >= contextSize * 0.8) {
				try {
					const compacted = await compactConversation(
						client,
						settings.defaultModel,
						currentMessages,
						lastAssistantContent,
						signal,
					)
					const payload = Buffer.from(JSON.stringify(compacted)).toString("base64")
					emitRunCompact(run, payload)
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
		if (run.sessionId) persistAssistant(run, run.assistantContent)
		if (run.sessionId) queueChatEmbeddingIndex()
		emitRunError(run, message)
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

function preTurnNotice(matches: string[]): string {
	return [
		"[AUTOMATED CLARA NOTICE] The latest user message appears to require external action or current external state.",
		`Matched trigger phrase(s): ${matches.join(", ")}`,
		"If answering truthfully requires reading, writing, searching, running, saving, remembering, queuing, or calling any tool, call the relevant tool before saying the work is done.",
		"If no tool is appropriate or available, say that plainly.",
	].join("\n")
}

function postTurnNotice(matches: string[]): string {
	return [
		"[AUTOMATED CLARA NOTICE] Your previous assistant message claimed or implied an external action, but no tool call was emitted.",
		`Matched action phrase(s): ${matches.join(", ")}`,
		"Call the matching tool now, or state plainly that you cannot perform the action.",
		"Do not repeat the promise without a tool call.",
	].join("\n")
}
