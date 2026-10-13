import { toolInventoryMessage } from "./tool-exposure"
import { createWorkingMemoryLoader } from "./working-memory"
import type OpenAI from "openai"
import type { IncomingChatMessage } from "./messages"
import { toWireMessages } from "./messages"
import { queueChatEmbeddingIndex } from "./search"
import { beginAgentWork } from "../core/agent-busy"
import { classifyToolIntent, errorMessage, isAbortError, normalizeToolIntentGuard } from "@clara/shared"
import {
	drainSteeringQueue,
	emitChatActivity,
	emitRunCompact,
	emitRunNotice,
	emitRunError,
	emitRunSteer,
	emitRunParts,
	finishRun,
	splitAssistantMessage,
	type ChatRun,
	type SteeredMessage,
} from "./run-state"
import {
	compactConversation,
	compactStoredConversation,
	boundedSummaryMaxTokens,
	compactionThreshold,
	contextSafetyMargin,
	estimateRequestTokens,
	estimateRequestSafetyTokens,
	isContextSizeError,
	resolveEffectiveContextWindow,
	resolvePlanningContextWindow,
} from "./compaction"
import { prepareChatExecutionContext, type ChatExecutionContext } from "./context"
import { streamAssistantTurn } from "./assistant-turn"
import { visibleAssistantContent } from "./assistant-content"
import { executeToolCalls } from "./tool-execution"
import { displayText, normalizeContent } from "$lib/types/chat"
import { getSessionsHandle } from "../core/user-db"
import { generateChatTitle } from "./titles"
import { activateContextSummary, loadActiveContextSnapshot, StaleContextSnapshotError } from "./context-store"
import { queueBackgroundContextCompaction } from "./background-compaction"
import { fetchModelContextWindow } from "../integrations/llm"
import { trimStoredContext } from "./context-trimming"
import { recoverBoundedContext } from "./context-fallback"
import { recordContextDiagnostic } from "./context-diagnostics"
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
			signal,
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
		const staticHeader = systemHeader?.content
		const loadWorkingMemory = createWorkingMemoryLoader(run.sessionId, context.toolPermissionScope)
		const refreshWorkingContext = async () => {
			if (!systemHeader || staticHeader === undefined) return
			const inventory = toolExposure?.availableToolNames
				? (toolInventoryMessage(toolExposure).content as string)
				: ""
			const memory = await loadWorkingMemory(resultContextBudget(activeContextWindow))
			const content = [inventory, memory].filter(Boolean).join("\n\n")
			systemHeader.content = !content
				? staticHeader
				: typeof staticHeader === "string"
					? `${staticHeader}\n\n${content}`
					: [...staticHeader, { type: "text", text: content }]
		}
		let currentMessages = [...systemMessages, ...cleanMessages]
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
		const activeUserMessages = cleanMessages.filter((message) => message.role === "user").slice(-1)
		let summaryRetryAfter = 0
		let pendingTransientMessages: typeof currentMessages = [...recoveryMessages]
		let terminalError: string | null = null
		let tokenSeq = 0
		let toolIntentCorrections = 0
		let executedToolCalls = false
		let goalCorrectionPending = false
		let correctionGoalId: string | undefined
		const compactionSettings = {
			enabled: settings.contextCompaction?.enabled !== false,
			model: settings.contextCompaction?.model?.trim()
				? settings.contextCompaction.model.trim()
				: settings.defaultModel,
			reservePercent: settings.contextCompaction?.reservePercent ?? 25,
			keepRecentTokens: settings.contextCompaction?.keepRecentTokens ?? 16_000,
			summaryMaxTokens: settings.contextCompaction?.summaryMaxTokens ?? 8_000,
		}
		let activeContextWindow = effectiveContextWindow
		let forceContextCompaction = false
		const compactionContextWindow =
			compactionSettings.enabled && compactionSettings.model !== settings.defaultModel
				? (resolveEffectiveContextWindow(
						undefined,
						await fetchModelContextWindow(
							settings.llmBaseUrl,
							settings.llmApiKey,
							compactionSettings.model,
							signal,
						),
					) ?? effectiveContextWindow)
				: effectiveContextWindow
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
							toWireMessages({ role: "user", content: entry.content }, { model: settings.defaultModel }),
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
				const db = getSessionsHandle().db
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
				run.sessionId ? getSessionsHandle().db : undefined,
				run.sessionId,
				resultContextBudget(activeContextWindow),
			)
			assertRequestBudget(
				[...systemMessages, ...activeUserMessages, ...pendingTransientMessages],
				tools,
				activeContextWindow,
				reserved,
			)
			let promptTokens = estimateRequestTokens(currentMessages, tools)
			let safetyTokens = estimateRequestSafetyTokens(currentMessages, tools)
			const compactAt = compactionThreshold(activeContextWindow, compactionSettings.reservePercent)
			let compactionFailure: string | null = null
			if (compactionSettings.enabled && compactAt && requestIndex >= summaryRetryAfter) {
				const hardLimit = activeContextWindow - contextSafetyMargin(activeContextWindow) - reserved
				if (forceContextCompaction || promptTokens >= compactAt || safetyTokens >= hardLimit) {
					run.phase = "compacting"
					let pausedSteers = false
					let bufferedSteers: SteeredMessage[] = []
					try {
						recordContextDiagnostic("automatic.started", {
							runId: run.id,
							sessionId: run.sessionId,
							requestIndex,
							promptTokens,
							safetyTokens,
							contextWindow: activeContextWindow,
							summaryModel: compactionSettings.model,
						})
						const storedSnapshot = run.sessionId ? storedConversation(run.sessionId) : null
						const transientSet = new Set(pendingTransientMessages)
						const ephemeralConversation = currentMessages
							.slice(systemMessages.length)
							.filter((message) => !transientSet.has(message))
						const immutableSafety = estimateRequestSafetyTokens(
							[...systemMessages, ...pendingTransientMessages],
							tools,
						)
						const summaryMaxTokens = boundedSummaryMaxTokens(
							compactionSettings.summaryMaxTokens,
							activeContextWindow,
							immutableSafety,
						)
						const initialRecentBudget = Math.min(
							compactionSettings.keepRecentTokens,
							Math.max(0, hardLimit - immutableSafety - summaryMaxTokens - reserved),
						)
						let committed = false
						let lastFailure = "No compacted candidate fit safely"
						for (const keepRecentTokens of decreasingBudgets(initialRecentBudget)) {
							const options = {
								keepRecentTokens,
								summaryMaxTokens,
								contextWindow: compactionContextWindow,
								wireModel: settings.defaultModel,
								completedSteps: true,
								protectedMessages: activeUserMessages,
							}
							const compactedResult = storedSnapshot
								? await compactStoredConversation(
										client,
										compactionSettings.model,
										storedSnapshot.messages,
										signal,
										options,
									)
								: null
							if (compactedResult?.summaryMode === "reference_only")
								throw new Error("Summarization failed; trim old exchanges and continue")
							const compactedWire =
								compactedResult?.wireMessages ??
								(await compactConversation(
									client,
									compactionSettings.model,
									ephemeralConversation,
									"",
									signal,
									options,
								))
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
							refreshGoal(compactedWire)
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

							if (run.sessionId) {
								if (!compactedResult || compactedResult.sourceMessageIds.length === 0) {
									throw new Error("Cannot persist compaction without stable source message IDs")
								}
								const contextCommit = activateContextSummary({
									sessionId: run.sessionId,
									expectedSnapshotId: storedSnapshot?.snapshotId ?? null,
									expectedMessages: storedSnapshot?.messages,
									content: compactedResult.summaryContent,
									sourceMessageIds: compactedResult.sourceMessageIds,
									retainedMessageIds: [
										...compactedResult.retainedMessageIds,
										...bufferedSteers.map((entry) => entry.messageId),
									],
									mode: compactedResult.summaryMode,
									model: compactionSettings.model,
								})
								emitRunCompact(run, {
									snapshotId: contextCommit.snapshotId,
									summaryMessageIds: [contextCommit.summaryMessageId],
								})
								const assistantMessageId =
									bufferedSteers.length > 0 ? splitAssistantMessage(run) : run.assistantMessageId
								emitRunSteer(
									run,
									bufferedSteers.map((entry) => entry.messageId),
									assistantMessageId,
								)
							}
							currentMessages = candidateMessages
							activeUserMessages.push(
								...compactingSteerMessages.filter((message) => message.role === "user"),
							)
							run.acceptingSteers = true
							pausedSteers = false
							promptTokens = candidatePromptTokens
							safetyTokens = candidateSafetyTokens
							forceContextCompaction = false
							committed = true
							break
						}
						if (!committed) throw new Error(lastFailure)
						emitChatActivity(run, "chat.compaction.completed", {
							phase: "preflight",
							promptTokens,
							contextWindow: activeContextWindow,
						})
						recordContextDiagnostic("automatic.completed", {
							runId: run.id,
							sessionId: run.sessionId,
							requestIndex,
							promptTokens,
							safetyTokens,
							contextWindow: activeContextWindow,
						})
					} catch (err: unknown) {
						if (bufferedSteers.length > 0) {
							run.steeringQueue.unshift(...bufferedSteers)
						}
						if (pausedSteers) run.acceptingSteers = true
						if (signal.aborted) throw err
						if (err instanceof StaleContextSnapshotError) continue
						const message = errorMessage(err)
						compactionFailure = message
						console.error("Preflight context compaction failed:", message)
						emitChatActivity(run, "chat.compaction.failed", { phase: "preflight", error: message })
						recordContextDiagnostic("automatic.failed", {
							runId: run.id,
							sessionId: run.sessionId,
							requestIndex,
							safetyTokens,
							contextWindow: activeContextWindow,
							error: message,
						})
					} finally {
						run.phase = "preparing"
					}
				}
			}
			const hardMargin = contextSafetyMargin(activeContextWindow)
			if (
				compactionFailure ||
				safetyTokens >= activeContextWindow - hardMargin - reserved ||
				(forceContextCompaction && !compactionSettings.enabled)
			) {
				// Protect the saved note while recovery trims conversation messages.
				refreshGoal([])
				const tokenLimit = Math.min(compactAt, activeContextWindow - hardMargin - reserved)
				const fallback = () =>
					recoverBoundedContext(currentMessages, {
						contextWindow: activeContextWindow,
						tokenLimit: Math.floor(tokenLimit * 0.85),
						tools,
						protectedMessages: [...activeUserMessages, ...pendingTransientMessages],
					})
				let recovered: ReturnType<typeof recoverBoundedContext> & { snapshotId?: number }
				try {
					const captured = run.sessionId ? loadActiveContextSnapshot(run.sessionId) : null
					recovered = captured?.messages.length
						? await trimStoredContext({
								sessionId: run.sessionId,
								snapshot: captured,
								database: getSessionsHandle().db,
								model: settings.defaultModel,
								systemMessages,
								pendingMessages: pendingTransientMessages,
								protectedMessages: activeUserMessages,
								tools,
								tokenLimit: Math.floor(tokenLimit * 0.85),
								resultBudget: resultContextBudget(activeContextWindow),
								signal,
							})
						: fallback()
				} catch (error) {
					if (signal.aborted) throw error
					console.error(
						"Could not persist trimmed context; continuing with live context:",
						errorMessage(error),
					)
					recovered = fallback()
				}
				if ("snapshotId" in recovered && typeof recovered.snapshotId === "number")
					emitRunCompact(run, { snapshotId: recovered.snapshotId, summaryMessageIds: [] })
				currentMessages = recovered.messages
				safetyTokens = recovered.safetyTokens
				promptTokens = estimateRequestTokens(currentMessages, tools)
				// Give work several exchanges to advance before retrying summarization.
				summaryRetryAfter = requestIndex + 5
				forceContextCompaction = false
				emitChatActivity(run, "chat.context.recovered", { requestIndex, ...recoveryMetadata(recovered) })
				recordContextDiagnostic("fallback.applied", {
					runId: run.id,
					sessionId: run.sessionId,
					requestIndex,
					contextWindow: activeContextWindow,
					...recoveryMetadata(recovered),
					reason: compactionFailure ?? "Context exceeds the request budget",
				})
				if (recovered.omittedMessages > 0 || recovered.reducedMessages > 0)
					emitRunNotice(run, "Continuing with recent context. Your full chat history is still saved.")
			}
			// Connections can finish during async context preparation/compaction. Re-run
			// budget planning if their schemas changed before sending the model request.
			refreshGoal()
			const refreshedTools = toolExposure?.visibleTools() ?? tools
			if (JSON.stringify(refreshedTools) !== JSON.stringify(tools)) {
				tools = refreshedTools
				continue
			}
			const streamEventStart = run.streamEvents.length
			assertRequestBudget(currentMessages, tools, activeContextWindow, reserved)
			let turn
			try {
				run.phase = "responding"
				turn = await streamAssistantTurn({
					run,
					client,
					requestIndex,
					model: settings.defaultModel,
					messages: currentMessages,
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
						summaryRetryAfter = 0
						forceContextCompaction = true
						continue
					}
				}
				throw error
			}
			toolExposure?.completeStep?.(
				turn.toolCalls.flatMap((call) => (call.function?.name ? [call.function.name] : [])),
			)
			acknowledgeToolJobFailures(pendingFailureIds, run.id)
			const observations = currentMessages.flatMap((message) =>
				(message.role === "tool" || pendingTransientMessages.includes(message)) &&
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
				acknowledgeToolCheckpoints(getSessionsHandle().db, observations, run.id)
			pendingFailureIds = []
			pendingTransientMessages = []
			tokenSeq = turn.tokenSeq
			if (turn.toolCalls.length === 0) {
				// A steer that arrived while this final turn was streaming is honored in the
				// same run: loop back so the top-of-loop drain injects it before the next call.
				// Keep this turn's text in the LLM context — the continuation call must see
				// what Clara just wrote, not just the steer.
				if (run.steeringQueue.length > 0 || hasToolJobFailures(run.sessionId)) {
					currentMessages.push({ role: "assistant", content: turn.assistantContent || null })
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
					currentMessages.push({ role: "assistant", content: turn.assistantContent || null })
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

			const didWork = turn.toolCalls.some((call) => {
				const name = call.function?.name ?? ""
				return !GOAL_BOOKKEEPING_TOOLS.has(name) || GOAL_INSPECTION_TOOLS.has(name)
			})
			executedToolCalls ||= didWork
			if (didWork) goalCorrectionPending = false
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
				maxContextBytes: resultContextBudget(activeContextWindow),
				acceptedJobIds: [...acceptedJobIds],
				continuation: { ...context.continuation, agentId, temperature, maxTokens },
				onParts: (parts) => {
					emitRunParts(run, parts)
				},
			})
			currentMessages.push(...toolResultMessages)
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
		// Automatic compaction is a preflight operation. Replacing the transcript
		// after the response has already streamed creates a client-visible gap and
		// invalidates the assistant row clients are rendering. The next request runs
		// the same threshold and hard-limit checks before any provider dispatch.
		if (run.sessionId) queueChatEmbeddingIndex()
		emitChatActivity(run, "chat.finished", { status: "done" })
		finishRun(run, "done")
		if (run.sessionId) {
			if (compactionSettings.enabled) {
				void queueBackgroundContextCompaction({
					sessionId: run.sessionId,
					client,
					summaryModel: compactionSettings.model,
					wireModel: settings.defaultModel,
					contextWindow: compactionContextWindow,
					activeContextWindow,
					summaryMaxTokens: compactionSettings.summaryMaxTokens,
				})
			}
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
			if (run.sessionId) queueChatEmbeddingIndex()
			emitChatActivity(run, "chat.cancelled")
			finishRun(run, "cancelled")
			return
		}
		const message = errorMessage(err)
		blockRunnableGoal(run.sessionId, message)
		if (run.sessionId) queueChatEmbeddingIndex()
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

function recoveryMetadata(result: ReturnType<typeof recoverBoundedContext>) {
	return {
		safetyTokens: result.safetyTokens,
		omittedMessages: result.omittedMessages,
		reducedMessages: result.reducedMessages,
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

function decreasingBudgets(initial: number): number[] {
	const budgets: number[] = []
	let current = Math.max(0, Math.floor(initial))
	for (;;) {
		if (!budgets.includes(current)) budgets.push(current)
		if (current === 0) return budgets
		current = current <= 1_024 ? 0 : Math.floor(current / 2)
	}
}

function storedConversation(sessionId: string): {
	snapshotId: number | null
	messages: { id: number; kind: "raw" | "summary"; role: "user" | "assistant"; content: unknown }[]
} {
	const captured = loadActiveContextSnapshot(sessionId)
	return {
		snapshotId: captured.snapshotId,
		messages: captured.messages
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map((message) => ({
				id: message.id,
				kind: message.kind,
				role: message.role as "user" | "assistant",
				content: message.content,
			})),
	}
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
