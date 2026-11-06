import { isRuntimeObservation } from "@clara/shared"
import { projectSystemContext } from "./system-context"
import { loadRecollections } from "../memory/context"
import { messageReference } from "./message-projection"
import { innerObservations, thoughtState } from "../inner-voice/store"
import { isInnerThoughtMetadata, parseAutonomySessionMetadata, parseWorkerSessionMetadata } from "./internal-sessions"
import { chatStore } from "./file-store"
import type OpenAI from "openai"
import type { IncomingChatMessage } from "./messages"
import { toWireMessages } from "./messages"
import { withMessageReference, sourceObservation, tagMessageReference } from "./message-projection"
import { beginAgentWork } from "../core/agent-busy"
import { errorMessage, isAbortError, isInnerProfile } from "@clara/shared"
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
import { contextSafetyMargin, resolvePlanningContextWindow } from "./context-budget"
import { prepareChatExecutionContext, type ChatExecutionContext } from "./context"
import { assistantTurnHost, publishTurnEvent } from "./turn-host"
import { nativeChat } from "../llm/native-request"
import { xmlToolCallIds } from "../llm/tool-calls"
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
		const effectiveContextWindow = resolvePlanningContextWindow(settings.contextSize, modelContextWindow)
		const resultBudget = resultContextBudget(effectiveContextWindow)
		const systemMessages = [...baseSystemMessages]
		const systemHeader = systemMessages.find((message) => message.role === "system")!
		let contextFrame = context.contextFrame
		let omittedContextEntries = 0
		const refreshWorkingContext = async (newThought: boolean) => {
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
		let pendingFailureIds: number[] = []
		let steered: ReturnType<typeof drainSteeringQueue> = []
		let prepared: ReturnType<typeof projectSystemContext> | undefined
		let activeWindow = effectiveContextWindow
		let reserved = responseReserve(activeWindow, maxTokens)
		let streamEventStart = 0
		let turnHost: ReturnType<typeof assistantTurnHost> | undefined
		let terminalError = ""
		try {
			const result = await nativeChat(
				client,
				{
					configuredWindow: settings.contextSize,
					modelWindow: modelContextWindow,
					newThought: body.newThoughtMessageId !== undefined,
					toolIntentGuard: settings.toolIntentGuard,
					userText: userMessageText,
					requiresAnswer:
						!inner &&
						context.toolPermissionScope.profile === "chat" &&
						!body.followUp &&
						!context.autonomyInput,
					request: {
						model: settings.defaultModel,
						temperature: effectiveTemperature,
						reasoningEffort: effectiveReasoningEffort,
						maxTokens,
					},
				},
				{
					signal,
					onRequest: (request, checkOnly) => turnHost!.options.onRequest(request, checkOnly),
					onLoopDetected: () => turnHost!.options.onLoopDetected(),
				},
				(event) => publishTurnEvent(run, event),
				async (event) => {
					if (event.type === "xml-ids") return { calls: xmlToolCallIds(event.calls) }
					if (event.type !== "chat-callback") throw new Error("Unknown native chat callback")
					const { name, data } = event
					switch (name) {
						case "state":
							return {
								thoughtActive:
									!isInnerThoughtMetadata(metadata) ||
									thoughtState(run.sessionId)?.status === "active",
							}
						case "step":
							steered = drainSteeringQueue(run)
							return {
								steered: steered.length,
								hasTranscript: !!(
									run.sessionId &&
									(run.assistantContent.trim() ||
										run.toolParts.length ||
										run.pendingMessageEvents?.length ||
										run.streamEvents
											.slice(run.messageEventStart)
											.some(
												(event) =>
													event.type === "image" ||
													event.type === "audio" ||
													event.type === "video",
											))
								),
							}
						case "split": {
							const nextId = splitAssistantMessage(run)
							emitRunSteer(run, [], nextId)
							return {}
						}
						case "failures": {
							const failures = takeToolJobFailures(run, body.toolFailureIds, resultBudget)
							for (const id of failures.jobIds ?? []) acceptedJobIds.add(id)
							persistCheckpoints(failures.messages)
							currentMessages.push(...failures.messages)
							pendingTransientMessages.push(...failures.messages)
							pendingFailureIds.push(...failures.ids)
							return {}
						}
						case "steer": {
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
								requestIndex: data.requestIndex,
							})
							return {}
						}
						case "prepare": {
							const { requestIndex, newThought, contextWindow: activeContextWindow } = data
							tools = toolExposure?.visibleTools() ?? tools
							await refreshWorkingContext(newThought)
							const reserved = responseReserve(activeContextWindow, maxTokens)
							const checkpoints = pendingTransientMessages.filter(
								(message) =>
									typeof message.content === "string" &&
									message.content.startsWith("Runtime tool checkpoint "),
							)
							if (checkpoints.length) {
								const db = getToolJobStore()
								const ids = checkpoints.map((message) =>
									(message.content as string)
										.split("\n", 1)[0]
										.slice("Runtime tool checkpoint ".length),
								)
								const id =
									ids.length === 1
										? ids[0]
										: combineToolCheckpoints(db, ids, run.sessionId, currentUserId())
								const combined = {
									...checkpoints[0],
									content: checkpointMessage(
										db,
										id,
										run.sessionId,
										resultContextBudget(activeContextWindow),
									),
								}
								const checkpointSet = new Set(checkpoints)
								const replace = (messages: typeof currentMessages) =>
									messages.flatMap((message) =>
										checkpointSet.has(message)
											? message === checkpoints[0]
												? [combined]
												: []
											: [message],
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
										return (
											id !== undefined &&
											(id === anchor || !!context.requestMessageIds?.includes(id))
										)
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
								? await loadRecollections(run.sessionId, settings, chatStore(), recollectionIds, {
										signal,
									})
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
							prepared = projected
							activeWindow = activeContextWindow
							return { request: { messages: projected.messages }, tools, refreshedTools }
						}
						case "begin-turn":
							streamEventStart = run.streamEvents.length
							reserved = responseReserve(activeWindow, maxTokens)
							assertRequestBudget(prepared!.messages, tools, activeWindow, reserved)
							run.phase = "responding"
							turnHost = assistantTurnHost({
								run,
								signal,
								requestIndex: data.requestIndex,
								innerVoice: isInnerProfile(context.toolPermissionScope.profile),
								subconsciousModel: context.subconsciousModel,
								template: contextFrame.template,
								memoryOmissions: prepared!.memoryOmissions,
							})
							return {}
						case "stream-status":
							turnHost?.release?.()
							turnHost = undefined
							return {
								emittedText: run.streamEvents
									.slice(streamEventStart)
									.some((event) => event.type === "text"),
							}
						case "consumed": {
							turnHost?.release?.()
							turnHost = undefined
							toolExposure?.completeStep?.([
								...data.toolCalls.flatMap((call) => (call.function?.name ? [call.function.name] : [])),
							])
							acknowledgeToolJobFailures(pendingFailureIds, run.id)
							const observations = currentMessages.flatMap((message) =>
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
										content.startsWith("Runtime tool checkpoint ") ||
										/job:[^\s"\\:]+:result/u.test(content),
								)
							)
								acknowledgeToolCheckpoints(getToolJobStore(), run.sessionId, observations)
							pendingFailureIds = []
							pendingTransientMessages = []
							return {
								steering: run.steeringQueue.length > 0,
								failures: hasToolJobFailures(run.sessionId),
							}
						}
						case "append":
							if (data.message.role === "assistant") appendAssistantTurn(data.message)
							else currentMessages.push(data.message)
							if (data.transient) pendingTransientMessages.push(data.message)
							return {}
						case "tools": {
							const toolResultMessages = await executeToolCalls({
								run,
								requestIndex: data.requestIndex,
								toolCalls: data.toolCalls,
								workspace,
								toolExposure,
								maxContextBytes: resultContextBudget(data.contextWindow),
								acceptedJobIds: [...acceptedJobIds],
								continuation: { ...context.continuation, agentId, temperature, maxTokens },
								onParts: (parts) => {
									emitRunParts(run, parts)
								},
							})
							currentMessages.push(
								...toolResultMessages.map((message) =>
									tagMessageReference(message, {
										sessionId: run.sessionId,
										messageId: run.assistantMessageId,
									}),
								),
							)
							tools = toolExposure?.visibleTools() ?? tools
							return {}
						}
						case "stop-steering": {
							const pending = {
								steering: run.steeringQueue.length > 0,
								failures: hasToolJobFailures(run.sessionId),
							}
							if (!pending.steering && !pending.failures) run.acceptingSteers = false
							return pending
						}
						default:
							throw new Error(`Unknown native chat callback: ${name}`)
					}
				},
			)
			terminalError = result.error
		} finally {
			turnHost?.release?.()
		}
		if (terminalError) {
			emitRunError(run, terminalError)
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
