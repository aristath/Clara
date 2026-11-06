import type { ModelClient } from "../llm/native-request"
import {
	createSystemContextFrame,
	prepareSystemContext,
	type SystemContextFrame,
	type SystemContextInput,
	type SystemContextSnapshot,
} from "./system-context"
import { tagMessageReference, type MessageReference } from "./message-projection"
import { contextOwner, contextOwnerSync } from "./context-owner"
import { resolvePlanningContextWindow } from "./context-budget"
import { resultContextBudget } from "../tools/result-context"
import { createWorkingMemoryLoader } from "./working-memory"
import { parseSessionMetadata } from "./privacy"
import type OpenAI from "openai"
import { loadSettings } from "../core/settings"
import { defaultWorkspace, expandSettings } from "../core/workspace"
import { resolveAgent } from "../instructions/agents"
import { listSkills, loadSkill, sanitizeSkillId, type Skill } from "../instructions/skills"
import { fetchModelContextWindow } from "../integrations/llm"
import { acquireMcpPool, type MCPPoolLease } from "../integrations/mcp-pool"
import { type AgentRunOpts, type ToolContext } from "../tools/registry"
import type { ToolPermissionScope } from "../tools/permissions"
import { createRunToolExposure, type ToolExposure } from "./tool-exposure"
import type { Settings, ToolPermissionProfileId } from "$lib/types/settings"
import { isSlashCommandName, parseSlashCommand } from "@clara/shared"
import type { Recollection } from "./related-memories"
import { type IncomingChatMessage } from "./messages"
import { contentText, normalizeContent } from "$lib/types/chat"
import { chatStore } from "./file-store"
import type { WorkerSessionMetadata, AutonomySessionMetadata } from "./internal-sessions"
import { routeModel } from "../llm/model-routing"
import { responseCall } from "../llm/response-engine"
import type { JobOwner } from "../tools/jobs/store"
import { currentUserId } from "../core/users"
import { COMPACTED_CONTEXT, CONTEXT_SEGMENTS } from "./compact-view"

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
	recallState?: unknown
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
	const { worker, autonomy, innerThought, privateWorker, profile } = contextOwnerSync<{
		worker: WorkerSessionMetadata | null
		autonomy: AutonomySessionMetadata | null
		innerThought: boolean
		privateWorker: boolean
		profile: ToolPermissionProfileId
	}>({ op: "context-metadata", meta: session?.meta })
	const route = await routeModel(settings, {
		kind: "chat",
		profile,
		brain: parseSessionMetadata(session?.meta).chat_brain,
		background: Boolean(autonomy) || innerThought || privateWorker,
		worker: !!worker,
		selectedEffort: parseSessionMetadata(session?.meta).reasoning_effort,
		newThought: input.newThoughtMessageId !== undefined,
	})
	Object.assign(settings, route.overrides)
	const { subconsciousModel, client } = route
	const effectiveReasoningEffort = route.effectiveReasoningEffort ?? undefined

	if (worker && worker.system.ownerUserId !== currentUserId()) throw new Error("Worker session ownership mismatch")
	const agentId = input.agentId ?? worker?.system.agent
	const agent = agentId ? await resolveAgent(agentId) : null
	if (agentId && !agent) throw new Error(`Agent '${agentId}' not found`)
	const forcedSkill = await resolveForcedSkill(input)

	const effectiveTemperature =
		responseCall<number | null>("model-temperature", [input.temperature, agent?.temperature]) ?? undefined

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
		reasoningLevels: route.reasoningLevels,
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
		const assembled = await contextOwner<{
			requestMessageIds: number[]
			cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
			references: (MessageReference | null)[]
			systemMessages: OpenAI.Chat.ChatCompletionMessageParam[]
			frame: SystemContextSnapshot
			omittedMessages: number
			autonomous: boolean
			autonomyInputIndices: number[]
			recollections: [number, Recollection[]][]
			recallState?: unknown
		}>(
			{
				op: "assemble-chat",
				directory: chatStore().directory,
				sessionId: input.sessionId,
				entries: input.messages.map((message) => ({
					message,
					segments: message[CONTEXT_SEGMENTS],
					compacted: message[COMPACTED_CONTEXT] === true,
				})),
				frame: contextFrame.snapshot,
				settings,
				modelContextWindow,
				maxTokens: input.maxTokens,
				newThoughtMessageId: input.newThoughtMessageId,
				tools: toolExposure.visibleTools(),
				retrieveMemories: input.retrieveMemories,
			},
			input.signal,
		)
		initialOmissions = assembled.omittedMessages
		contextFrame = createSystemContextFrame(assembled.frame)
		const cleanMessages = assembled.cleanMessages.map((message, index) =>
			assembled.references[index] ? tagMessageReference(message, assembled.references[index]) : message,
		)
		const { requestMessageIds, systemMessages } = assembled
		const recollections = new Map(assembled.recollections)

		return {
			requestMessageIds,
			autonomyInput: assembled.autonomous
				? assembled.autonomyInputIndices.map((index) => cleanMessages[index])
				: undefined,
			recollections,
			recallState: assembled.recallState,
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
