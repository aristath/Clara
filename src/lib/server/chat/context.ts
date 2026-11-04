import type { ModelClient } from "../llm/native-request"
import {
	projectSystemContext,
	prepareSystemContext,
	type SystemContextFrame,
	type SystemContextInput,
} from "./system-context"
import { messageReference } from "./message-projection"
import { contextSafetyMargin, resolvePlanningContextWindow } from "./context-budget"
import { responseReserve } from "./request-budget"
import { resultContextBudget } from "../tools/result-context"
import { createWorkingMemoryLoader } from "./working-memory"
import { parseSessionMetadata } from "./privacy"
import type OpenAI from "openai"
import { loadSettings } from "../core/settings"
import { defaultWorkspace, expandSettings } from "../core/workspace"
import { resolveAgent } from "../instructions/agents"
import { listSkills, loadSkill, sanitizeSkillId, type Skill } from "../instructions/skills"
import { createLLMClient, fetchModelContextWindow } from "../integrations/llm"
import { acquireMcpPool, type MCPPoolLease } from "../integrations/mcp-pool"
import { type AgentRunOpts, type ToolContext } from "../tools/registry"
import type { ToolPermissionScope } from "../tools/permissions"
import { createRunToolExposure, type ToolExposure } from "./tool-exposure"
import type { Settings } from "$lib/types/settings"
import {
	resolveChatBrain,
	resolveChatReasoningEffort,
	resolveWorkerReasoningEffort,
	reasoningOptions,
	isSlashCommandName,
	parseSlashCommand,
	isInnerProfile,
} from "@clara/shared"
import { loadRecollections } from "../memory/context"
import type { Recollection } from "./related-memories"
import { toWireMessages, toPlanningWireMessages, type IncomingChatMessage } from "./messages"
import { contentText, normalizeContent } from "$lib/types/chat"
import { chatStore } from "./file-store"
import type { FileChatMessage } from "./markdown"
import { parseWorkerSessionMetadata, parseAutonomySessionMetadata, isInnerThoughtMetadata } from "./internal-sessions"
import { innerObservations } from "../inner-voice/store"
import { subconciousConnection } from "../integrations/subconcious"
import type { JobOwner } from "../tools/jobs/store"
import { currentUserId } from "../core/users"
import { compactContextMessages, compactionFingerprint } from "./compact-view"
import { resolveChatCompaction } from "@clara/shared"
import { isContinuation } from "./continuation"

export interface ChatContextInput {
	messages: IncomingChatMessage[]
	sessionId?: string
	agentId?: string
	skillId?: string
	temperature?: number
	maxTokens?: number
	newThoughtMessageId?: number
	followUp?: boolean
	signal: AbortSignal
	/** Whether to prepare recall when assembling the context (default true). */
	retrieveMemories?: boolean
}

export interface ChatExecutionContext {
	requestMessageIds?: number[]
	autonomyInput?: OpenAI.Chat.ChatCompletionMessageParam[]
	recollections?: ReadonlyMap<number, Recollection[]>
	systemContext: (omittedMessages?: number, newThought?: boolean) => Promise<SystemContextFrame>
	contextFrame: SystemContextFrame
	continuation?: JobOwner["continuation"]
	settings: Settings
	subconsciousModel?: boolean
	modelContextWindow?: number
	effectiveTemperature: number | undefined
	effectiveReasoningEffort?: string
	cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
	client: ModelClient
	mcpLease: MCPPoolLease
	toolContext: ToolContext
	toolPermissionScope: ToolPermissionScope
	toolExposure: ToolExposure
	tools: OpenAI.Chat.ChatCompletionTool[]
	workspace: string
	systemMessages: OpenAI.Chat.ChatCompletionMessageParam[]
}

export async function prepareChatExecutionContext(input: ChatContextInput): Promise<ChatExecutionContext> {
	const settings = expandSettings(await loadSettings())
	const session = input.sessionId ? chatStore().session(input.sessionId) : undefined
	const worker = parseWorkerSessionMetadata(session?.meta)
	const autonomy = parseAutonomySessionMetadata(session?.meta)
	const innerThought = isInnerThoughtMetadata(session?.meta)
	const privateWorker = !!worker && isInnerProfile(worker.system.profile)
	const profile =
		worker?.system.profile ??
		(innerThought ? "inner_thought" : autonomy?.system.autonomyKind === "generic" ? "inner_autonomy" : "chat")
	const subconsciousModel =
		isInnerProfile(profile) ||
		(profile === "chat" && resolveChatBrain(parseSessionMetadata(session?.meta).chat_brain) === "subconscious")
	if (subconsciousModel) {
		const connection = await subconciousConnection()
		settings.defaultModel = settings.innerVoiceModel ?? "subconcious"
		settings.llmBaseUrl = connection.baseUrl
		settings.llmApiKey = connection.apiKey
	}
	if (isInnerProfile(profile)) settings.toolIntentGuard = { ...settings.toolIntentGuard!, enabled: false }
	if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")

	const sourceMessages = resolveRunMessages(input.messages, input.sessionId)
	const request = sourceMessages.findLast(
		(message) => message.role === "user" && !isContinuation(contentText(normalizeContent(message.content))),
	)
	const latestUser = sourceMessages.findLast((message) => message.role === "user")
	const requestMessageIds = [...new Set([request?.id, latestUser?.id].filter((id): id is number => !!id))]
	const compaction = resolveChatCompaction(settings.chatCompaction)
	const compactedMessages = input.sessionId
		? compactContextMessages(
				sourceMessages,
				chatStore().directory,
				input.sessionId,
				compaction.recentMessages,
				compactionFingerprint(compaction),
			)
		: sourceMessages
	// Keep the completed response available when starting another thought.
	const messages = compactedMessages.map((message) =>
		message.id === input.newThoughtMessageId || (message.role === "user" && requestMessageIds.includes(message.id!))
			? sourceMessages.find((source) => source.id === message.id)!
			: message,
	)
	const autonomyInputId =
		autonomy || innerThought || privateWorker
			? messages.findLast((message) => message.role === "user")?.id
			: undefined
	if (worker && worker.system.ownerUserId !== currentUserId()) throw new Error("Worker session ownership mismatch")
	const agentId = input.agentId ?? worker?.system.agent
	const agent = agentId ? await resolveAgent(agentId) : null
	if (agentId && !agent) throw new Error(`Agent '${agentId}' not found`)
	const forcedSkill = await resolveForcedSkill(input)

	const selectedEffort = parseSessionMetadata(session?.meta).reasoning_effort
	let effectiveReasoningEffort =
		worker && selectedEffort !== "off"
			? resolveWorkerReasoningEffort(settings, selectedEffort)
			: resolveChatReasoningEffort(settings, selectedEffort)
	if (input.newThoughtMessageId !== undefined && (!effectiveReasoningEffort || effectiveReasoningEffort === "off")) {
		const { defaultEffort, levels } = reasoningOptions(settings)
		effectiveReasoningEffort = defaultEffort !== "off" ? defaultEffort : levels.find((level) => level !== "off")
	}
	const effectiveTemperature = typeof input.temperature === "number" ? input.temperature : agent?.temperature
	const planning = messages.map((message) => {
		const options = {
			model: settings.defaultModel,
			sessionId: input.sessionId,
			preserveReasoning: input.newThoughtMessageId !== undefined && message.id === input.newThoughtMessageId,
			runtimeInput: innerThought
				? ("inner_thought" as const)
				: privateWorker
					? ("private_branch" as const)
					: !!autonomy,
		}
		return { message, options, wire: toPlanningWireMessages(message, options) }
	})
	const observations = input.sessionId ? innerObservations(input.sessionId) : []
	const planningMessages = planning.flatMap((entry) => [
		...entry.wire,
		...observations.filter((m) => messageReference(m)?.messageId === entry.message.id),
	])

	const client = createLLMClient(
		settings.llmBaseUrl,
		settings.llmApiKey,
		autonomy || innerThought || privateWorker ? "background" : "interactive",
	)
	const modelContextWindow = await fetchModelContextWindow(
		settings.llmBaseUrl,
		settings.llmApiKey,
		settings.defaultModel,
		input.signal,
	)
	const skills = await listSkills()
	const workspace = worker?.system.workspace ?? (settings.workspace || defaultWorkspace())
	const toolContext: ToolContext = {
		profile,
		reasoningLevels: reasoningOptions(settings).levels,
		skills: skills.length > 0 ? skills : undefined,
		sessionId: input.sessionId,
		parentJobId: worker?.system.jobId,
		parentIteration: worker?.system.iteration,
		agentRunner: async (prompt, opts) =>
			runSubAgent({
				prompt,
				opts: {
					...opts,
					parentSessionId: input.sessionId,
					parentJobId: worker?.system.jobId,
					parentIteration: worker?.system.iteration,
					profile,
					workspace,
				},
				signal: opts?.signal ?? input.signal,
			}),
	}

	// The process-owned pool connects and retries in the background. A broken MCP
	// must not delay an otherwise unrelated assistant run.
	const mcpLease = await acquireMcpPool(settings.mcpServers ?? [], {
		waitForInitial: false,
		signal: input.signal,
	})
	try {
		const toolPermissionScope: ToolPermissionScope = {
			profile,
			settings,
			sessionId: input.sessionId,
		}
		const toolExposure = createRunToolExposure({
			toolContext,
			mcpLease,
			mcpServers: settings.mcpServers,
			permissionScope: toolPermissionScope,
			signal: input.signal,
		})
		const loadWorkingMemory = createWorkingMemoryLoader(input.sessionId, toolPermissionScope)
		const window = resolvePlanningContextWindow(settings.contextSize, modelContextWindow)
		let initialOmissions = 0
		const systemContext = async (omittedMessages = 0, newThought = false) =>
			prepareSystemContext({
				newThought,
				followUp: newThought && input.followUp === true,
				settings,
				workspace,
				sessionId: input.sessionId,
				agent,
				forcedSkill,
				additionalSystemPrompt: worker?.system.systemPrompt,
				workingMemory: await loadWorkingMemory(resultContextBudget(window)),
				lease: mcpLease,
				exposure: toolExposure,
				signal: input.signal,
				omittedMessages: initialOmissions + omittedMessages,
			})
		let contextFrame = await systemContext(0, input.newThoughtMessageId !== undefined)
		const systemMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
			{ role: "system", content: contextFrame.render() },
		]
		const selectionOptions = {
			tokenLimit: window - contextSafetyMargin(window) - responseReserve(window, input.maxTokens),
			tools: toolExposure.visibleTools(),
			protectedMessages: planningMessages.filter((message) => {
				const id = messageReference(message)?.messageId
				return (
					id !== undefined &&
					(requestMessageIds.includes(id) || id === input.newThoughtMessageId || id === autonomyInputId)
				)
			}),
		}
		const combined = [...systemMessages, ...planningMessages]
		const preliminary = projectSystemContext(contextFrame, combined, selectionOptions)
		const messageIds = new Set(
			preliminary.sourceMessages.flatMap((m) => {
				const ref = messageReference(m)
				return ref ? [ref.messageId] : []
			}),
		)
		const recollections =
			input.sessionId && input.retrieveMemories !== false
				? await loadRecollections(input.sessionId, settings, chatStore(), messageIds, { signal: input.signal })
				: new Map<number, Recollection[]>()
		const selected = projectSystemContext(contextFrame, combined, { ...selectionOptions, recollections })
		initialOmissions = selected.omittedMessages
		const initialFrame = contextFrame
		contextFrame = {
			...initialFrame,
			render: (omittedMessages = 0) => initialFrame.render(initialOmissions + omittedMessages),
			runtime: initialFrame.runtime
				? (omittedMessages = 0) => initialFrame.runtime!(initialOmissions + omittedMessages)
				: undefined,
		}
		systemMessages[0] = selected.messages[0]
		const retained = new Set(selected.sourceMessages)
		const cleanMessages = (
			await Promise.all(
				planning
					.filter((entry) => entry.wire.some((message) => retained.has(message)))
					.map(async (entry) => [
						...(await toWireMessages(entry.message, entry.options)),
						...observations.filter(
							(m) => retained.has(m) && messageReference(m)?.messageId === entry.message.id,
						),
					]),
			)
		).flat()

		return {
			requestMessageIds,
			autonomyInput:
				autonomy || innerThought || privateWorker
					? cleanMessages.filter((message) => messageReference(message)?.messageId === autonomyInputId)
					: undefined,
			recollections,
			systemContext,
			contextFrame,
			continuation: { agentId, skillId: forcedSkill?.id, temperature: input.temperature },
			settings,
			subconsciousModel,
			modelContextWindow,
			effectiveTemperature,
			effectiveReasoningEffort,
			cleanMessages,
			client,
			mcpLease,
			toolContext,
			toolPermissionScope,
			toolExposure,
			tools: toolExposure.visibleTools(),
			workspace,
			systemMessages,
		}
	} catch (error) {
		await mcpLease.release()
		throw error
	}
}

export function resolveRunMessages(
	messages: IncomingChatMessage[],
	sessionId?: string,
	load: (id: string) => Pick<FileChatMessage, "id" | "role" | "content" | "created_at">[] = (id) =>
		chatStore().messages(id),
): IncomingChatMessage[] {
	if (!sessionId) return messages
	const resolved: IncomingChatMessage[] = []
	for (const message of load(sessionId)) {
		resolved.push({
			id: message.id,
			created_at: message.created_at,
			role: message.role === "user" ? "user" : "assistant",
			content: message.content,
		})
	}
	return resolved
}

export async function runSubAgent(input: {
	prompt: string
	opts?: AgentRunOpts
	signal: AbortSignal
}): Promise<string> {
	const { runClaraAgentJob, runMagiJob } = await import("../tools/workflows/runtime")
	const run = input.opts?.agent === "magi" ? runMagiJob : runClaraAgentJob
	return run(input.prompt, { ...input.opts, signal: input.signal })
}

export async function buildSystemPrompt(
	input: SystemContextInput & {
		cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
		hasExternalContext?: boolean
	},
): Promise<string> {
	return (await prepareSystemContext(input)).render()
}

async function loadForcedSkill(skillId: string): Promise<Skill> {
	const normalized = sanitizeSkillId(skillId)
	const skill = await loadSkill(normalized)
	if (!skill || skill.disabled === true) throw new Error(`Skill '${normalized}' not found`)
	return { ...skill, id: normalized }
}

async function resolveForcedSkill(input: ChatContextInput): Promise<Skill | null> {
	if (input.skillId) return loadForcedSkill(input.skillId)

	const skillId = slashSkillIdFromLatestUserMessage(input.messages)
	if (!skillId) return null

	const normalized = sanitizeSkillId(skillId)
	const skill = await loadSkill(normalized)
	if (!skill || skill.disabled === true) return null
	return { ...skill, id: normalized }
}

export function slashSkillIdFromLatestUserMessage(messages: IncomingChatMessage[]): string | null {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index]
		if (message.role !== "user") continue
		const parsed = parseSlashCommand(contentText(normalizeContent(message.content)))
		if (!parsed?.name || isSlashCommandName(parsed.name) || parsed.args.length === 0) return null
		const normalized = sanitizeSkillId(parsed.name)
		return normalized === parsed.name ? normalized : null
	}
	return null
}
