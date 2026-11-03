import { memoryRevisions } from "../memory/observations"
import { markdownMemoryEngine } from "../memory/markdown-config"
import { recollectionReference } from "./related-memories"
import { isRuntimeObservation } from "@clara/shared"
import { projectSystemContext } from "./system-context"
import { loadRecollections } from "../memory/context"
import { messageReference } from "./message-projection"
import { executeShortcode } from "../shortcodes/runtime"
import { innerObservations, thoughtState } from "../inner-voice/store"
import { isInnerThoughtMetadata, parseAutonomySessionMetadata, parseWorkerSessionMetadata } from "./internal-sessions"
import { chatStore } from "./file-store"
import type OpenAI from "openai"
import type { IncomingChatMessage } from "./messages"
import { toWireMessages } from "./messages"
import { withMessageReference, sourceObservation, tagMessageReference } from "./message-projection"
import { beginAgentWork } from "../core/agent-busy"
import {
	classifyToolIntent,
	normalizeToolIntentGuard,
	toolIntentNotice,
	errorMessage,
	isAbortError,
	isInnerProfile,
} from "@clara/shared"
import {
	drainSteeringQueue,
	emitChatActivity,
	emitRunError,
	emitRunSteer,
	emitRunParts,
	finishRun,
	splitAssistantMessage,
	type ChatRun,
} from "./run-state"
import { contextSafetyMargin, isContextSizeError, resolvePlanningContextWindow } from "./context-budget"
import { prepareChatExecutionContext, type ChatExecutionContext } from "./context"
import { streamAssistantTurn } from "./assistant-turn"
import { visibleAssistantContent } from "./assistant-content"
import { executeToolCalls } from "./tool-execution"
import { displayText, normalizeContent } from "$lib/types/chat"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { generateChatTitle } from "./titles"
import {
	takeToolJobFailures,
	acknowledgeToolJobFailures,
	hasToolJobFailures,
	releaseToolJobFailures,
	toolJobResumeMessages,
} from "./tool-job-failures"
import { acknowledgeToolCheckpoints, checkpointMessage, combineToolCheckpoints } from "./tool-checkpoints"
import { currentUserId } from "../core/users"
import { resultContextBudget } from "../tools/result-context"
import { assertRequestBudget, boundModelToolMessages, responseReserve } from "./request-budget"

const MAX_TOOL_ITERATIONS = 100
const MAX_TOOL_INTENT_CORRECTIONS = 2

export interface ChatRequestBody {
	messages: IncomingChatMessage[]
	agentId?: string
	skillId?: string
	temperature?: number
	maxTokens?: number
	/** Start a fresh reasoning-enabled assistant turn after this completed response. */
	newThoughtMessageId?: number
	/** Internal provenance for a self-scheduled continuation; never supplied by a user turn. */
	followUp?: boolean
	sessionId?: string
	/** Internal durable restart checkpoint, supplied by the message dispatcher. */
	resumeJobIds?: string[]
	toolFailureIds?: number[]
}

export async function executeChatRun(run: ChatRun, body: ChatRequestBody): Promise<void> {
	const metadata = run.sessionId ? chatStore(run.userId).session(run.sessionId)?.meta : undefined
	const inner =
		isInnerThoughtMetadata(metadata) ||
		parseAutonomySessionMetadata(metadata)?.system.autonomyKind === "generic" ||
		isInnerProfile(parseWorkerSessionMetadata(metadata)?.system.profile)
	const finishAgentWork = beginAgentWork(inner ? "inner" : "chat", run.id)
	const { messages, agentId, temperature, maxTokens } = body
	const signal = run.abort.signal
	let mcpLease: ChatExecutionContext["mcpLease"] | undefined

	try {
		const context = await prepareChatExecutionContext({
			messages,
			sessionId: run.sessionId || undefined,
			agentId,
			skillId: body.skillId,
			temperature,
			maxTokens,
			newThoughtMessageId: body.newThoughtMessageId,
			followUp: body.followUp,
			signal,
			retrieveMemories: true,
		})
		mcpLease = context.mcpLease
		const {
			settings,
			modelContextWindow,
			effectiveTemperature,
			effectiveReasoningEffort,
			cleanMessages,
			client,
			toolExposure,
			tools: initialTools,
			workspace,
			systemMessages: baseSystemMessages,
		} = context
		const userMessageText = body.newThoughtMessageId ? "" : latestUserMessageText(messages)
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
		const continuedResults = new Set<string>()
		const effectiveContextWindow = resolvePlanningContextWindow(settings.contextSize, modelContextWindow)
		const resultBudget = resultContextBudget(effectiveContextWindow)
		const systemMessages = [...baseSystemMessages]
		const systemHeader = systemMessages.find((message) => message.role === "system")!
		let contextFrame = context.contextFrame
		let omittedContextEntries = 0
		const refreshWorkingContext = async () => {
			contextFrame = await context.systemContext(omittedContextEntries, newThought)
			systemHeader.content = contextFrame.render()
			if (run.sessionId)
				for (const observation of innerObservations(run.sessionId))
					if (!currentMessages.some((m) => m.content === observation.content))
						currentMessages.push(observation)
		}
		let currentMessages = [...systemMessages, ...cleanMessages]
		const appendAssistantTurn = (message: OpenAI.Chat.ChatCompletionAssistantMessageParam) => {
			const reference = {
				sessionId: run.sessionId,
				messageId: run.assistantMessageId,
				createdAt: run.assistantMessageCreatedAt,
			}
			const projected = withMessageReference(message, reference)
			if (projected) {
				currentMessages.push(
					...(run.sessionId && run.assistantMessageId > 0 ? [sourceObservation(reference, "assistant")] : []),
					projected,
				)
			}
		}
		const recoveryMessages = body.resumeJobIds?.length
			? toolJobResumeMessages(body.resumeJobIds, run.sessionId, resultBudget)
			: []
		currentMessages.push(...recoveryMessages)
		const acceptedJobIds = new Set(body.resumeJobIds ?? [])
		const persistCheckpoints = (observations: typeof currentMessages) => {
			for (const observation of observations)
				if (
					typeof observation.content === "string" &&
					observation.content.startsWith("Runtime tool checkpoint ")
				)
					emitRunParts(run, [
						{
							type: "tool_result",
							id: observation.content.split("\n", 1)[0].slice("Runtime tool checkpoint ".length),
							name: "runtime_checkpoint",
							result: observation.content,
						},
					])
		}
		persistCheckpoints(recoveryMessages)
		const activeInputMessages =
			context.autonomyInput ??
			cleanMessages
				.filter(
					(message) =>
						message.role === "user" &&
						!isRuntimeObservation(message) &&
						!(
							Array.isArray(message.content) &&
							message.content.some(
								(part) =>
									part.type === "text" &&
									part.text.startsWith("Tool image observation (not a new user instruction):"),
							)
						),
				)
				.slice(-1)
		let pendingTransientMessages: typeof currentMessages = [...recoveryMessages]
		let terminalError: string | null = null
		let tokenSeq = 0
		let toolIntentCorrections = 0
		let finalResponseRecovery = false
		let hasVisibleResponse = false
		let completedInlineActions = false
		let executedToolCalls = false
		const toolIntentGuard = normalizeToolIntentGuard(settings.toolIntentGuard)
		if (toolIntentGuard.enabled && userMessageText) {
			const preTurnIntent = classifyToolIntent(userMessageText, toolIntentGuard.preTurnPhrases)
			if (preTurnIntent.matched) {
				const notice = {
					role: "user",
					content: toolIntentNotice(toolIntentGuard.preTurnNotice, preTurnIntent.matches),
				} as const
				currentMessages.push(notice)
				pendingTransientMessages.push(notice)
				emitChatActivity(run, "tool_intent_guard.pre_turn", {
					matches: preTurnIntent.matches,
				})
			}
		}

		let activeContextWindow = effectiveContextWindow

		let newThought = body.newThoughtMessageId !== undefined
		let iterations = 0
		let pendingFailureIds: number[] = []
		while (true) {
			if (run.steeringQueue.length) {
				continuedResults.clear()
			}
			if (isInnerThoughtMetadata(metadata) && thoughtState(run.sessionId)?.status !== "active") break
			if (signal.aborted) {
				emitChatActivity(run, "chat.cancelled")
				await finishRun(run, "cancelled")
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
			// A model/tool exchange is complete even while the user-visible run continues.
			if (
				iterations > 1 &&
				!steered.length &&
				run.sessionId &&
				(run.assistantContent.trim() ||
					run.toolParts.length ||
					run.pendingMessageEvents?.length ||
					run.streamEvents
						.slice(run.messageEventStart)
						.some((event) => event.type === "image" || event.type === "audio" || event.type === "video"))
			) {
				const nextId = splitAssistantMessage(run)
				emitRunSteer(run, [], nextId)
			}
			const failures = takeToolJobFailures(run, body.toolFailureIds, resultBudget)
			for (const id of failures.jobIds ?? []) acceptedJobIds.add(id)
			persistCheckpoints(failures.messages)
			currentMessages.push(...failures.messages)
			pendingTransientMessages.push(...failures.messages)
			pendingFailureIds.push(...failures.ids)
			if (steered.length > 0) {
				newThought = false
				finalResponseRecovery = false
				hasVisibleResponse = false
				completedInlineActions = false
				const steeredWireMessages = (
					await Promise.all(
						steered.map((entry) =>
							toWireMessages(
								{
									id: entry.messageId,
									created_at: entry.createdAt,
									role: "user",
									content: entry.content,
								},
								{ model: settings.defaultModel, sessionId: run.sessionId },
							),
						),
					)
				).flat()
				currentMessages.push(...steeredWireMessages)
				activeInputMessages.push(
					...steeredWireMessages.filter(
						(message) => message.role === "user" && !isRuntimeObservation(message),
					),
				)
				const newAssistantMessageId = splitAssistantMessage(run)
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
			tools = toolExposure?.visibleTools() ?? tools
			await refreshWorkingContext()
			const reserved = responseReserve(activeContextWindow, maxTokens)
			const checkpoints = pendingTransientMessages.filter(
				(message) =>
					typeof message.content === "string" && message.content.startsWith("Runtime tool checkpoint "),
			)
			if (checkpoints.length) {
				const db = getToolJobStore()
				const ids = checkpoints.map((message) =>
					(message.content as string).split("\n", 1)[0].slice("Runtime tool checkpoint ".length),
				)
				const id = ids.length === 1 ? ids[0] : combineToolCheckpoints(db, ids, run.sessionId, currentUserId())
				const combined = {
					...checkpoints[0],
					content: checkpointMessage(db, id, run.sessionId, resultContextBudget(activeContextWindow)),
				}
				const checkpointSet = new Set(checkpoints)
				const replace = (messages: typeof currentMessages) =>
					messages.flatMap((message) =>
						checkpointSet.has(message) ? (message === checkpoints[0] ? [combined] : []) : [message],
					)
				currentMessages = replace(currentMessages)
				pendingTransientMessages = replace(pendingTransientMessages)
				if (ids.length > 1) persistCheckpoints([combined])
			}
			currentMessages = boundModelToolMessages(
				currentMessages,
				run.sessionId ? getToolJobStore() : undefined,
				run.sessionId,
				resultContextBudget(activeContextWindow),
			)
			assertRequestBudget(
				[...systemMessages, ...activeInputMessages, ...pendingTransientMessages],
				tools,
				activeContextWindow,
				reserved,
			)
			const selectionOptions = {
				tools,
				tokenLimit: activeContextWindow - contextSafetyMargin(activeContextWindow) - reserved,
				protectedMessages: [
					...activeInputMessages,
					...pendingTransientMessages,
					...currentMessages.filter((message) => {
						const anchor = newThought ? body.newThoughtMessageId : undefined
						const id = messageReference(message)?.messageId
						return id !== undefined && (id === anchor || !!context.requestMessageIds?.includes(id))
					}),
				],
			}
			const preliminary = projectSystemContext(contextFrame, currentMessages, selectionOptions)
			const recollectionIds = new Set(
				preliminary.sourceMessages.flatMap((message) => {
					const reference = messageReference(message)
					return reference ? [reference.messageId] : []
				}),
			)
			const recollections = run.sessionId
				? await loadRecollections(run.sessionId, settings, chatStore(), recollectionIds, { signal })
				: context.recollections
			const projected = projectSystemContext(contextFrame, currentMessages, {
				...selectionOptions,
				recollections,
			})
			currentMessages = projected.sourceMessages
			omittedContextEntries += projected.omittedMessages
			if (projected.omittedMessages)
				emitChatActivity(run, "chat.context.window_changed", {
					requestIndex,
					omittedMessages: projected.omittedMessages,
					safetyTokens: projected.safetyTokens,
				})
			const refreshedTools = toolExposure?.visibleTools() ?? tools
			if (JSON.stringify(refreshedTools) !== JSON.stringify(tools)) {
				tools = refreshedTools
				continue
			}
			if (run.sessionId && recollections) {
				const supplied = new Set(
					projected.messages.flatMap((message) => {
						const ref = recollectionReference(message)
						return ref ? [ref.memoryId] : []
					}),
				)
				memoryRevisions(
					run.sessionId,
					markdownMemoryEngine(settings).root,
					[...recollections.values()].flat().filter((memory) => supplied.has(memory.id)),
				)
			}
			const streamEventStart = run.streamEvents.length
			assertRequestBudget(projected.messages, tools, activeContextWindow, reserved)
			let turn
			try {
				run.phase = "responding"
				turn = await streamAssistantTurn({
					subconsciousModel: context.subconsciousModel,
					innerVoice: isInnerProfile(context.toolPermissionScope.profile),
					shortcodes: contextFrame.shortcodes,
					template: contextFrame.template,
					retryMessages: (observations) =>
						projectSystemContext(
							{
								...contextFrame,
								render: (omitted = 0) => contextFrame.render(projected.omittedMessages + omitted),
								runtime: contextFrame.runtime
									? (omitted = 0) => contextFrame.runtime!(projected.omittedMessages + omitted)
									: undefined,
							},
							[...projected.sourceMessages, ...observations],
							{
								...selectionOptions,
								recollections,
								protectedMessages: [...selectionOptions.protectedMessages, ...observations],
							},
						).messages,
					onShortcode: async (invocation, attempt, plan) => {
						const result = await executeShortcode(invocation, {
							generationAttempt: attempt,
							plan,
							run,
							requestIndex,
							workspace,
							toolExposure,
							maxContextBytes: resultContextBudget(activeContextWindow),
							acceptedJobIds: [...acceptedJobIds],
							continuation: { ...context.continuation, agentId, temperature, maxTokens },
						})
						const key = result.continuationKey
						if (!result.continue || !key) return result
						if (continuedResults.has(key)) return { ...result, continue: false }
						continuedResults.add(key)
						return result
					},
					run,
					client,
					requestIndex,
					newThought,
					model: settings.defaultModel,
					messages: projected.messages,
					memoryOmissions: projected.memoryOmissions,
					tools,
					temperature: effectiveTemperature,
					reasoningEffort: finalResponseRecovery ? "off" : effectiveReasoningEffort,
					maxTokens,
					contextWindow: activeContextWindow,
					signal,
					tokenSeq,
				})
			} catch (error) {
				const emittedText = run.streamEvents.slice(streamEventStart).some((event) => event.type === "text")
				if (!emittedText && isContextSizeError(error)) {
					const smallerWindow = Math.max(512, Math.floor(activeContextWindow / 2))
					if (smallerWindow < activeContextWindow) {
						activeContextWindow = smallerWindow
						continue
					}
				}
				throw error
			}
			toolExposure?.completeStep?.([
				...turn.toolCalls.flatMap((call) => (call.function?.name ? [call.function.name] : [])),
			])
			hasVisibleResponse ||= visibleAssistantContent(turn.emittedContent ?? turn.assistantContent).length > 0
			if (turn.shortcodeMessages?.length) {
				executedToolCalls = true
				completedInlineActions = true
			}
			acknowledgeToolJobFailures(pendingFailureIds, run.id)
			const observations = [...currentMessages, ...(turn.shortcodeMessages ?? [])].flatMap((message) =>
				(message.role === "tool" ||
					isRuntimeObservation(message) ||
					pendingTransientMessages.includes(message)) &&
				typeof message.content === "string"
					? [message.content]
					: [],
			)
			if (
				run.sessionId &&
				observations.some(
					(content) =>
						content.startsWith("Runtime tool checkpoint ") || /job:[^\s"\\:]+:result/u.test(content),
				)
			)
				acknowledgeToolCheckpoints(getToolJobStore(), run.sessionId, observations)
			pendingFailureIds = []
			pendingTransientMessages = []
			tokenSeq = turn.tokenSeq
			if (turn.toolCalls.length === 0) {
				if (turn.shortcodeMessages?.length) {
					appendAssistantTurn({
						role: "assistant",
						content: (turn.contextContent ?? turn.assistantContent) || null,
					})
					currentMessages.push(
						...turn.shortcodeMessages.map((message) =>
							tagMessageReference(message, {
								sessionId: run.sessionId,
								messageId: run.assistantMessageId,
							}),
						),
					)
					if (turn.shortcodeContinue) continue
				}
				// A steer that arrived while this final turn was streaming is honored in the
				// same run: loop back so the top-of-loop drain injects it before the next call.
				// Keep this turn's text in the LLM context — the continuation call must see
				// what Clara just wrote, not just the steer.
				if (run.steeringQueue.length > 0 || hasToolJobFailures(run.sessionId)) {
					if (!turn.shortcodeMessages?.length)
						appendAssistantTurn({
							role: "assistant",
							content: (turn.contextContent ?? turn.assistantContent) || null,
						})
					continue
				}
				if (toolIntentGuard.enabled && !executedToolCalls) {
					const postTurnIntent = classifyToolIntent(
						visibleAssistantContent(turn.assistantContent),
						toolIntentGuard.postTurnPhrases,
					)
					if (postTurnIntent.matched) {
						if (toolIntentCorrections >= MAX_TOOL_INTENT_CORRECTIONS) {
							terminalError = `tool-intent guard could not resolve missing tool call after ${MAX_TOOL_INTENT_CORRECTIONS} correction attempts`
							emitRunError(run, terminalError)
							break
						}
						toolIntentCorrections++
						if (!turn.shortcodeMessages?.length)
							appendAssistantTurn({
								role: "assistant",
								content: (turn.contextContent ?? turn.assistantContent) || null,
							})
						const notice = {
							role: "user",
							content: toolIntentNotice(toolIntentGuard.postTurnNotice, postTurnIntent.matches),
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
				// A provider can stop after emitting only reasoning. Keep that private
				// and recover the missing answer instead of accepting a silent chat turn.
				// Own thoughts, background work, and completed inline actions may be silent.
				if (
					!inner &&
					context.toolPermissionScope.profile === "chat" &&
					!newThought &&
					!body.followUp &&
					!context.autonomyInput &&
					!completedInlineActions &&
					!hasVisibleResponse
				) {
					if (finalResponseRecovery) {
						terminalError =
							"The model did not provide a visible response, even after retrying with thinking disabled."
						emitRunError(run, terminalError)
						break
					}
					finalResponseRecovery = true
					const notice = {
						role: "system",
						name: "clara_runtime",
						content:
							"Your previous attempt ended without a visible response. Provide your final answer to the user's latest message now. Keep internal reasoning out of the answer. Any completed tool actions are already recorded; do not repeat them.",
					} as const
					currentMessages.push(notice)
					pendingTransientMessages.push(notice)
					emitChatActivity(run, "chat.response.recovery", {
						requestIndex,
						reason: "missing_visible_response",
					})
					continue
				}
				run.acceptingSteers = false
				break
			}

			executedToolCalls = true
			appendAssistantTurn({
				role: "assistant",
				content: (turn.contextContent ?? turn.assistantContent) || null,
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
				maxContextBytes: resultContextBudget(activeContextWindow),
				acceptedJobIds: [...acceptedJobIds],
				continuation: { ...context.continuation, agentId, temperature, maxTokens },
				onParts: (parts) => {
					emitRunParts(run, parts)
				},
			})
			currentMessages.push(
				...[...toolResultMessages, ...(turn.shortcodeMessages ?? [])].map((message) =>
					tagMessageReference(message, { sessionId: run.sessionId, messageId: run.assistantMessageId }),
				),
			)
			tools = toolExposure?.visibleTools() ?? tools
		}

		if (terminalError) {
			emitChatActivity(run, "chat.failed", { error: terminalError })
			await finishRun(run, "error", terminalError)
			return
		}

		emitChatActivity(run, "chat.finished", { status: "done" })
		await finishRun(run, "done")
		if (run.sessionId) {
			// The transcript stream is already complete. Generate the title as
			// post-response bookkeeping so naming never delays Clara's answer.
			void generateChatTitle({
				store: chatStore(),
				sessionId: run.sessionId,
				client,
				model: settings.defaultModel,
			})
		}
	} catch (err: unknown) {
		if (isAbortError(err) || signal.aborted) {
			emitChatActivity(run, "chat.cancelled")
			await finishRun(run, "cancelled")
			return
		}
		const message = errorMessage(err)

		emitRunError(run, message)
		emitChatActivity(run, "chat.failed", { error: message })
		await finishRun(run, "error", message)
	} finally {
		releaseToolJobFailures(run.id)
		try {
			await mcpLease?.release()
		} catch (error) {
			console.error("MCP lease release failed:", error)
		} finally {
			finishAgentWork()
		}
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
