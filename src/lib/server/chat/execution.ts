import type OpenAI from "openai"
import type { IncomingChatMessage } from "./messages"
import { messageParamText, toWireMessages } from "./messages"
import { queueChatEmbeddingIndex } from "./search"
import { interruptAutonomy } from "../autonomy/service"
import { beginAgentWork } from "../core/agent-busy"
import { classifyToolIntent, errorMessage, isAbortError, normalizeToolIntentGuard } from "@clara/shared"
import {
	drainSteeringQueue,
	emitChatActivity,
	emitRunCompact,
	emitRunError,
	emitRunSteer,
	emitRunToolPart,
	finishRun,
	persistAssistant,
	reanchorAssistantMessage,
	splitAssistantMessage,
	type ChatRun,
	type SteeredMessage,
} from "./run-state"
import {
	compactConversation,
	compactStoredConversation,
	compactionThreshold,
	contextSafetyMargin,
	estimateRequestTokens,
	estimateRequestSafetyTokens,
	resolveEffectiveContextWindow,
} from "./compaction"
import { prepareChatExecutionContext, type ChatExecutionContext } from "./context"
import { streamAssistantTurn } from "./assistant-turn"
import { executeToolCalls } from "./tool-execution"
import { displayText, normalizeContent, type MessageRole } from "$lib/types/chat"
import { getSessionsHandle } from "../core/user-db"
import { generateChatTitle } from "./titles"
import { loadChatMessages, replaceChatMessagesWithAssistantAnchor } from "./sessions"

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
	let mcpLease: ChatExecutionContext["mcpLease"] | undefined

	try {
		const context = await prepareChatExecutionContext({
			messages,
			agentId,
			skillId: body.skillId,
			temperature,
			signal,
		})
		mcpLease = context.mcpLease
		const {
			settings,
			modelContextWindow,
			effectiveTemperature,
			cleanMessages,
			client,
			toolExposure,
			tools: initialTools,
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

		let tools = initialTools
		let currentMessages = [...systemMessages, ...cleanMessages]
		let pendingTransientMessages: typeof currentMessages = []
		let fullAssistantContent = ""
		let terminalError: string | null = null
		let tokenSeq = 0
		let toolIntentCorrections = 0
		let executedToolCalls = false
		const compactionSettings = {
			enabled: settings.contextCompaction?.enabled !== false,
			reservePercent: settings.contextCompaction?.reservePercent ?? 25,
			keepRecentTokens: settings.contextCompaction?.keepRecentTokens ?? 16_000,
			summaryMaxTokens: settings.contextCompaction?.summaryMaxTokens ?? 8_000,
		}
		const effectiveContextWindow = resolveEffectiveContextWindow(settings.contextSize, modelContextWindow)
		if (!effectiveContextWindow) {
			throw new Error(
				"Cannot determine the model context window safely. Restore router model metadata or set a trusted context limit override in settings.",
			)
		}
		const compactAt = effectiveContextWindow
			? compactionThreshold(effectiveContextWindow, compactionSettings.reservePercent)
			: undefined
		const toolIntentGuard = normalizeToolIntentGuard(settings.toolIntentGuard)
		if (toolIntentGuard.enabled && userMessageText) {
			const preTurnIntent = classifyToolIntent(userMessageText, toolIntentGuard.preTurnPhrases)
			if (preTurnIntent.matched) {
				const notice = {
					role: "user",
					content: preTurnNotice(preTurnIntent.matches),
				} as const
				currentMessages.push(notice)
				pendingTransientMessages.push(notice)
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
			let promptTokens = estimateRequestTokens(currentMessages, tools)
			let safetyTokens = estimateRequestSafetyTokens(currentMessages, tools)
			if (compactionSettings.enabled && compactAt) {
				const hardLimit = effectiveContextWindow - contextSafetyMargin(effectiveContextWindow)
				if (promptTokens >= compactAt || safetyTokens >= hardLimit) {
					let pausedSteers = false
					let bufferedSteers: SteeredMessage[] = []
					try {
						const storedSnapshot = run.sessionId ? storedConversation(run.sessionId) : null
						const transientSet = new Set(pendingTransientMessages)
						const ephemeralConversation = currentMessages
							.slice(systemMessages.length)
							.filter((message) => !transientSet.has(message))
						const immutableSafety = estimateRequestSafetyTokens(
							[...systemMessages, ...pendingTransientMessages],
							tools,
						)
						const initialRecentBudget = Math.min(
							compactionSettings.keepRecentTokens,
							Math.max(0, hardLimit - immutableSafety - compactionSettings.summaryMaxTokens - 2_048),
						)
						let committed = false
						let lastFailure = "No compacted candidate fit safely"
						for (const keepRecentTokens of decreasingBudgets(initialRecentBudget)) {
							const options = {
								keepRecentTokens,
								summaryMaxTokens: compactionSettings.summaryMaxTokens,
								contextWindow: effectiveContextWindow,
							}
							const compactedResult = storedSnapshot
								? await compactStoredConversation(
										client,
										settings.defaultModel,
										storedSnapshot,
										signal,
										options,
									)
								: null
							const compactedWire =
								compactedResult?.wireMessages ??
								(await compactConversation(
									client,
									settings.defaultModel,
									ephemeralConversation,
									"",
									signal,
									options,
								))
							const compactedStored =
								compactedResult?.storedMessages ?? wireMessagesForStorage(compactedWire)

							// Freeze steering only for the validation-and-commit boundary. If the
							// candidate is too large, restore every queued steer before retrying
							// with fewer retained turns.
							run.acceptingSteers = false
							pausedSteers = true
							bufferedSteers = drainSteeringQueue(run)
							const compactingSteerMessages = (
								await Promise.all(
									bufferedSteers.map((entry) =>
										toWireMessages(
											{ role: "user", content: entry.content },
											{ model: settings.defaultModel },
										),
									),
								)
							).flat()
							const candidateMessages = [
								...systemMessages,
								...compactedWire,
								...pendingTransientMessages,
								...compactingSteerMessages,
							]
							const candidatePromptTokens = estimateRequestTokens(candidateMessages, tools)
							const candidateSafetyTokens = estimateRequestSafetyTokens(candidateMessages, tools)
							if (candidatePromptTokens >= compactAt || candidateSafetyTokens >= hardLimit) {
								lastFailure = `Compacted candidate is still too large (${candidateSafetyTokens} safety-estimated tokens)`
								run.steeringQueue.unshift(...bufferedSteers)
								bufferedSteers = []
								run.acceptingSteers = true
								pausedSteers = false
								continue
							}

							const replacement = [
								...compactedStored,
								...bufferedSteers.map((entry) => ({ role: "user" as const, content: entry.content })),
							]
							if (run.sessionId) {
								const assistantMessageId = replaceChatMessagesWithAssistantAnchor(
									run.sessionId,
									replacement,
								)
								if (assistantMessageId === null) {
									throw new Error(
										`Cannot persist compaction: session '${run.sessionId}' no longer exists`,
									)
								}
								reanchorAssistantMessage(run, assistantMessageId)
								emitRunCompact(run)
								emitRunSteer(
									run,
									bufferedSteers.map((entry) => entry.messageId),
									assistantMessageId,
								)
							}
							currentMessages = candidateMessages
							fullAssistantContent = ""
							run.acceptingSteers = true
							pausedSteers = false
							promptTokens = candidatePromptTokens
							safetyTokens = candidateSafetyTokens
							committed = true
							break
						}
						if (!committed) throw new Error(lastFailure)
						emitChatActivity(run, "chat.compaction.completed", {
							phase: "preflight",
							promptTokens,
							contextWindow: effectiveContextWindow,
						})
					} catch (err: unknown) {
						if (bufferedSteers.length > 0) {
							run.steeringQueue.unshift(...bufferedSteers)
						}
						if (pausedSteers) run.acceptingSteers = true
						const message = errorMessage(err)
						console.error("Preflight context compaction failed:", message)
						emitChatActivity(run, "chat.compaction.failed", { phase: "preflight", error: message })
					}
				}
			}
			const hardMargin = contextSafetyMargin(effectiveContextWindow)
			if (safetyTokens >= effectiveContextWindow - hardMargin) {
				throw new Error(
					`Context is too large to send safely (${safetyTokens} safety-estimated tokens for a ${effectiveContextWindow}-token model)`,
				)
			}
			const turn = await streamAssistantTurn({
				run,
				client,
				requestIndex,
				model: settings.defaultModel,
				messages: currentMessages,
				tools,
				temperature: effectiveTemperature,
				maxTokens,
				contextWindow: effectiveContextWindow,
				signal,
				tokenSeq,
				contentPrefix: fullAssistantContent,
			})
			pendingTransientMessages = []
			fullAssistantContent += turn.emittedContent
			tokenSeq = turn.tokenSeq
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
						const notice = {
							role: "user",
							content: postTurnNotice(postTurnIntent.matches),
						} as const
						currentMessages.push(notice)
						pendingTransientMessages.push(notice)
						emitChatActivity(run, "tool_intent_guard.post_turn", {
							requestIndex,
							matches: postTurnIntent.matches,
							correction: toolIntentCorrections,
						})
						continue
					}
				}
				run.acceptingSteers = false
				break
			}

			executedToolCalls = true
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
				toolExposure,
				onPart: (part) => {
					emitRunToolPart(run, part)
					if (run.sessionId) persistAssistant(run, fullAssistantContent)
				},
			})
			currentMessages.push(...toolResultMessages)
			tools = toolExposure?.visibleTools() ?? tools
			if (run.sessionId) persistAssistant(run, fullAssistantContent)

			// set_status is conversational metadata, not a request for another model
			// step. If Clara already produced a visible reply, a status-only call is
			// complete on its own. Thinking-only or empty turns still continue so a
			// status update at the beginning or during reasoning cannot swallow the
			// answer. A real steer queued during execution also always wins.
			if (turn.hasVisibleContent && statusOnlyToolCalls(turn.toolCalls) && run.steeringQueue.length === 0) {
				run.acceptingSteers = false
				break
			}
		}

		if (terminalError) {
			if (run.sessionId) persistAssistant(run, fullAssistantContent)
			emitChatActivity(run, "chat.failed", { error: terminalError })
			finishRun(run, "error", terminalError)
			return
		}

		// Automatic compaction is a preflight operation. Replacing the transcript
		// after the response has already streamed creates a client-visible gap and
		// invalidates the assistant row clients are rendering. The next request runs
		// the same threshold and hard-limit checks before any provider dispatch.
		if (run.sessionId) persistAssistant(run, fullAssistantContent)
		if (run.sessionId) queueChatEmbeddingIndex()
		emitChatActivity(run, "chat.finished", { status: "done" })
		finishRun(run, "done")
		if (run.sessionId) {
			// The transcript stream is already complete. Generate the title as
			// post-response bookkeeping so naming never delays Clara's answer.
			void generateChatTitle({
				store: getSessionsHandle(),
				sessionId: run.sessionId,
				client,
				model: settings.defaultModel,
			})
		}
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
		try {
			await mcpLease?.release()
		} catch (error) {
			console.error("MCP lease release failed:", error)
		} finally {
			finishAgentWork()
		}
	}
}

function statusOnlyToolCalls(toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]): boolean {
	return toolCalls.length > 0 && toolCalls.every((toolCall) => toolCall.function?.name === "set_status")
}

function latestUserMessageText(messages: IncomingChatMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]
		if (message.role !== "user") continue
		return displayText(normalizeContent(message.content))
	}
	return ""
}

function decreasingBudgets(initial: number): number[] {
	const budgets: number[] = []
	let current = Math.max(0, Math.floor(initial))
	for (;;) {
		if (!budgets.includes(current)) budgets.push(current)
		if (current === 0) return budgets
		current = current <= 1_024 ? 0 : Math.floor(current / 2)
	}
}

function storedConversation(sessionId: string): { role: "user" | "assistant"; content: unknown }[] {
	return loadChatMessages(sessionId)
		.filter((message) => message.role === "user" || message.role === "assistant")
		.map((message) => ({ role: message.role as "user" | "assistant", content: message.content }))
}

function wireMessagesForStorage(
	messages: Parameters<typeof messageParamText>[0][],
): { role: MessageRole; content: string }[] {
	return messages.flatMap((message) => {
		const content = messageParamText(message).trim()
		if (!content) return []
		return [{ role: message.role === "user" ? "user" : "assistant", content }]
	})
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
