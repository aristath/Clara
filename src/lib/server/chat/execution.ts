import { recallPendingMemories, loadRecollections } from "../memory/context"
import { messageReference } from "./message-projection"
import { loadShortcodeSnapshot } from "../shortcodes/snapshot"
import { executeShortcode } from "../shortcodes/runtime"
import { rollingContext } from "./rolling-context"
import { chatStore } from "./file-store"
import type OpenAI from "openai"
import type { IncomingChatMessage } from "./messages"
import { toWireMessages } from "./messages"
import { withMessageReference } from "./message-projection"
import { beginAgentWork } from "../core/agent-busy"
import { classifyToolIntent, errorMessage, isAbortError, normalizeToolIntentGuard } from "@clara/shared"
import {
	drainSteeringQueue,
	emitChatActivity,
	emitRunNotice,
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
import {
	TOOL_RECOVERY_INSTRUCTIONS,
	acknowledgeToolCheckpoints,
	checkpointMessage,
	combineToolCheckpoints,
} from "./tool-checkpoints"
import { currentUserId } from "../core/users"
import { workingContextSuffix } from "./working-context"
import { resultContextBudget } from "../tools/result-context"
import { assertRequestBudget, boundModelToolMessages, responseReserve } from "./request-budget"
import {
	GOAL_BOOKKEEPING_TOOLS,
	GOAL_INSPECTION_TOOLS,
	GOAL_CONTEXT_PREFIX,
	getSessionGoal,
	goalContext,
	sessionGoalStore,
	type GoalResume,
} from "./goals"

const MAX_TOOL_ITERATIONS = 100
const MAX_TOOL_INTENT_CORRECTIONS = 2

export interface ChatRequestBody {
	messages: IncomingChatMessage[]
	agentId?: string
	skillId?: string
	temperature?: number
	maxTokens?: number
	sessionId?: string
	/** Internal durable restart checkpoint, supplied by the message dispatcher. */
	resumeJobIds?: string[]
	toolFailureIds?: number[]
	goalResume?: GoalResume
}

export async function executeChatRun(run: ChatRun, body: ChatRequestBody): Promise<void> {
	const finishAgentWork = beginAgentWork("chat", run.id)
	const { messages, agentId, temperature, maxTokens } = body
	const signal = run.abort.signal
	let mcpLease: ChatExecutionContext["mcpLease"] | undefined

	try {
		if (body.goalResume) {
			const goal = getSessionGoal(run.sessionId)
			if (
				goal?.id !== body.goalResume.id ||
				goal.revision !== body.goalResume.revision ||
				goal.status !== "active"
			) {
				finishRun(run, "done")
				return
			}
		}
		if (run.sessionId && messages.some((message) => message.role === "user")) {
			const store = sessionGoalStore()
			const messageId = store.latestUserMessage(run.sessionId)
			if (messageId) store.activateForUserReply(run.sessionId, messageId)
		}
		const context = await prepareChatExecutionContext({
			messages,
			sessionId: run.sessionId || undefined,
			agentId,
			skillId: body.skillId,
			temperature,
			maxTokens,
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
		const effectiveContextWindow = resolvePlanningContextWindow(settings.contextSize, modelContextWindow)
		const resultBudget = resultContextBudget(effectiveContextWindow)
		const systemMessages = baseSystemMessages.map((message) =>
			message.role === "system"
				? {
						...message,
						content:
							typeof message.content === "string"
								? `${message.content}\n\n${TOOL_RECOVERY_INSTRUCTIONS}`
								: [...message.content, { type: "text" as const, text: TOOL_RECOVERY_INSTRUCTIONS }],
					}
				: message,
		)
		const systemHeader = systemMessages.find((message) => message.role === "system")
		let staticHeader = systemHeader?.content
		if (typeof staticHeader === "string" && context.roomPrompt)
			staticHeader = staticHeader.replace(`\n\n${context.roomPrompt}`, "")
		let shortcodeSnapshot = loadShortcodeSnapshot(toolExposure?.availableDefinitions?.() ?? [])
		let shortcodePrompt = context.shortcodePrompt
		const refreshWorkingContext = async () => {
			if (!systemHeader || staticHeader === undefined) return
			shortcodeSnapshot = loadShortcodeSnapshot(toolExposure?.availableDefinitions?.() ?? [])
			if (typeof staticHeader === "string" && shortcodePrompt)
				staticHeader = staticHeader.replace(shortcodePrompt, () => shortcodeSnapshot.instructions)
			shortcodePrompt = shortcodeSnapshot.instructions
			const content = await workingContextSuffix(mcpLease, toolExposure, settings, signal)
			systemHeader.content = !content
				? staticHeader
				: typeof staticHeader === "string"
					? `${staticHeader}\n\n${content}`
					: [...staticHeader, { type: "text", text: content }]
		}
		let currentMessages = [...systemMessages, ...cleanMessages]
		const appendAssistantTurn = (message: OpenAI.Chat.ChatCompletionAssistantMessageParam) => {
			const projected = withMessageReference(message, {
				sessionId: run.sessionId,
				messageId: run.assistantMessageId,
			})
			if (projected) currentMessages.push(projected)
		}
		let goalMessage: OpenAI.Chat.ChatCompletionMessageParam | undefined
		const refreshGoal = (visibleMessages = currentMessages) => {
			if (goalMessage) {
				const index = systemMessages.indexOf(goalMessage)
				if (index >= 0) systemMessages.splice(index, 1)
				currentMessages = currentMessages.filter(
					(message) =>
						message !== goalMessage &&
						!(
							message.role === "system" &&
							typeof message.content === "string" &&
							message.content.startsWith(GOAL_CONTEXT_PREFIX)
						),
				)
			}
			const content = run.sessionId ? goalContext(run.sessionId, visibleMessages) : null
			goalMessage = content ? { role: "system", content } : undefined
			if (goalMessage) {
				systemMessages.push(goalMessage)
				currentMessages.splice(systemMessages.length - 1, 0, goalMessage)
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
		const activeUserMessages = cleanMessages
			.filter(
				(message) =>
					message.role === "user" &&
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
		let executedToolCalls = false
		let goalCorrectionPending = false
		let correctionGoalId: string | undefined
		let activeContextWindow = effectiveContextWindow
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
		let pendingFailureIds: number[] = []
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
				if (run.sessionId)
					for (const entry of steered) sessionGoalStore().activateForUserReply(run.sessionId, entry.messageId)
				goalCorrectionPending = false
				const steeredWireMessages = (
					await Promise.all(
						steered.map((entry) =>
							toWireMessages(
								{ id: entry.messageId, role: "user", content: entry.content },
								{ model: settings.defaultModel, sessionId: run.sessionId },
							),
						),
					)
				).flat()
				currentMessages.push(...steeredWireMessages)
				activeUserMessages.push(...steeredWireMessages.filter((message) => message.role === "user"))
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
			refreshGoal()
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
				[...systemMessages, ...activeUserMessages, ...pendingTransientMessages],
				tools,
				activeContextWindow,
				reserved,
			)
			if (run.sessionId) await recallPendingMemories(run.sessionId, settings)
			const recollectionIds = new Set(
				currentMessages.flatMap((message) => {
					const reference = messageReference(message)
					return reference ? [reference.messageId] : []
				}),
			)
			const recollections = run.sessionId
				? await loadRecollections(run.sessionId, settings, chatStore(), recollectionIds)
				: context.recollections
			const projected = rollingContext(currentMessages, {
				tools,
				tokenLimit: activeContextWindow - contextSafetyMargin(activeContextWindow) - reserved,
				protectedMessages: [...activeUserMessages, ...pendingTransientMessages],
				recollections,
			})
			currentMessages = projected.sourceMessages
			if (projected.omittedMessages)
				emitChatActivity(run, "chat.context.window_changed", {
					requestIndex,
					omittedMessages: projected.omittedMessages,
					safetyTokens: projected.safetyTokens,
				})
			refreshGoal()
			const refreshedTools = toolExposure?.visibleTools() ?? tools
			if (JSON.stringify(refreshedTools) !== JSON.stringify(tools)) {
				tools = refreshedTools
				continue
			}
			const streamEventStart = run.streamEvents.length
			assertRequestBudget(projected.messages, tools, activeContextWindow, reserved)
			let turn
			try {
				run.phase = "responding"
				turn = await streamAssistantTurn({
					shortcodes: shortcodeSnapshot.recipes,
					onShortcode: (invocation) =>
						executeShortcode(invocation, {
							run,
							requestIndex,
							workspace,
							toolExposure,
							maxContextBytes: resultContextBudget(activeContextWindow),
							acceptedJobIds: [...acceptedJobIds],
							continuation: { ...context.continuation, agentId, temperature, maxTokens },
						}),
					run,
					client,
					requestIndex,
					model: settings.defaultModel,
					messages: projected.messages,
					memoryOmissions: projected.memoryOmissions,
					tools,
					temperature: effectiveTemperature,
					reasoningEffort: effectiveReasoningEffort,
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
				...(turn.shortcodeToolNames ?? []),
			])
			if (turn.shortcodeMessages?.length) {
				executedToolCalls = true
				goalCorrectionPending = false
			}
			acknowledgeToolJobFailures(pendingFailureIds, run.id)
			const observations = [...currentMessages, ...(turn.shortcodeMessages ?? [])].flatMap((message) =>
				(message.role === "tool" ||
					(message.role === "user" && message.name === "shortcode_receipt") ||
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
				acknowledgeToolCheckpoints(observations)
			pendingFailureIds = []
			pendingTransientMessages = []
			tokenSeq = turn.tokenSeq
			if (turn.toolCalls.length === 0) {
				if (turn.shortcodeMessages?.length) {
					appendAssistantTurn({ role: "assistant", content: turn.assistantContent || null })
					currentMessages.push(...turn.shortcodeMessages)
					if (turn.shortcodeContinue) continue
				}
				// A steer that arrived while this final turn was streaming is honored in the
				// same run: loop back so the top-of-loop drain injects it before the next call.
				// Keep this turn's text in the LLM context — the continuation call must see
				// what Clara just wrote, not just the steer.
				if (run.steeringQueue.length > 0 || hasToolJobFailures(run.sessionId)) {
					if (!turn.shortcodeMessages?.length)
						appendAssistantTurn({ role: "assistant", content: turn.assistantContent || null })
					continue
				}
				const goal = getSessionGoal(run.sessionId)
				if (goal?.status === "active") {
					const store = sessionGoalStore()
					if (store.pending(run.sessionId, goal).length) {
						store.update(run.sessionId, goal.id, {
							status: "waiting",
							wait_for: "jobs",
							progress: goal.progress || "Waiting for accepted work to finish.",
						})
						break
					}
					if (goalCorrectionPending && correctionGoalId === goal.id) {
						store.update(run.sessionId, goal.id, {
							status: "blocked",
							progress:
								"The model ended twice without advancing or completing the runnable goal. Inspect the saved work before resuming.",
						})
						emitRunNotice(
							run,
							"The goal is unfinished. I stopped because I did not advance it after a continuation reminder.",
						)
						break
					}
					goalCorrectionPending = true
					correctionGoalId = goal.id
					if (!turn.shortcodeMessages?.length)
						appendAssistantTurn({ role: "assistant", content: turn.assistantContent || null })
					const notice = {
						role: "system" as const,
						content:
							"The saved goal is still active. Continue the next concrete action, verify and complete it, or use goal_update to record a real dependency or blocker. A status or progress message does not complete the task. Follow the latest user instructions.",
					}
					currentMessages.push(notice)
					pendingTransientMessages.push(notice)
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
						appendAssistantTurn({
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

			const didWork = turn.toolCalls.some((call) => {
				const name = call.function?.name ?? ""
				return !GOAL_BOOKKEEPING_TOOLS.has(name) || GOAL_INSPECTION_TOOLS.has(name)
			})
			executedToolCalls ||= didWork
			if (didWork) goalCorrectionPending = false
			appendAssistantTurn({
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
				maxContextBytes: resultContextBudget(activeContextWindow),
				acceptedJobIds: [...acceptedJobIds],
				continuation: { ...context.continuation, agentId, temperature, maxTokens },
				onParts: (parts) => {
					emitRunParts(run, parts)
				},
			})
			currentMessages.push(...toolResultMessages, ...(turn.shortcodeMessages ?? []))
			tools = toolExposure?.visibleTools() ?? tools

			const goal = getSessionGoal(run.sessionId)
			if (
				!didWork &&
				goalCorrectionPending &&
				goal &&
				goal.id === correctionGoalId &&
				goal.status === "active" &&
				run.steeringQueue.length === 0
			) {
				sessionGoalStore().update(run.sessionId, goal.id, {
					status: "blocked",
					progress:
						"The model only changed bookkeeping after a continuation reminder. No concrete work advanced; inspect before resuming.",
				})
				emitRunNotice(
					run,
					"The goal is unfinished. I stopped because only status or progress changed after the continuation reminder.",
				)
				break
			}
		}

		if (terminalError) {
			blockRunnableGoal(run.sessionId, terminalError)
			emitChatActivity(run, "chat.failed", { error: terminalError })
			finishRun(run, "error", terminalError)
			return
		}

		emitChatActivity(run, "chat.finished", { status: "done" })
		finishRun(run, "done")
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
			finishRun(run, "cancelled")
			return
		}
		const message = errorMessage(err)
		blockRunnableGoal(run.sessionId, message)

		emitRunError(run, message)
		emitChatActivity(run, "chat.failed", { error: message })
		finishRun(run, "error", message)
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

function blockRunnableGoal(sessionId: string, reason: string): void {
	try {
		const goal = getSessionGoal(sessionId)
		if (goal?.status === "active")
			sessionGoalStore().update(sessionId, goal.id, { status: "blocked", progress: reason.slice(0, 4000) })
	} catch (error) {
		console.error("Could not record the goal interruption:", error)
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
