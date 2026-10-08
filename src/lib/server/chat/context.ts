import type OpenAI from "openai"
import { loadSettings } from "../core/settings"
import { defaultWorkspace, expandSettings } from "../core/workspace"
import { loadIdentity } from "../core/identity"
import { resolveAgent } from "../instructions/agents"
import { listSkills, loadSkill, sanitizeSkillId, type Skill } from "../instructions/skills"
import { createLLMClient, fetchModelContextWindow } from "../integrations/llm"
import { acquireMcpPool, type MCPPoolLease } from "../integrations/mcp-pool"
import { type AgentRunOpts, type ToolContext } from "../tools/registry"
import type { ToolPermissionScope } from "../tools/permissions"
import { createRunToolExposure, type ToolExposure } from "./tool-exposure"
import type { Settings } from "$lib/types/settings"
import type { ResolvedAgent } from "$lib/types/agents"
import { formatLocalDateTimeWithWeekday, isSlashCommandName, parseSlashCommand } from "@clara/shared"
import { llmString } from "../llm/strings"
import { createLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { buildMemoryContext } from "../memory/context"
import { formatEventContext } from "../events/context"
import { toWireMessages, type IncomingChatMessage } from "./messages"
import { contentText, normalizeContent } from "$lib/types/chat"
import { loadActiveContext, type ContextMessage } from "./context-store"
import { getSessionsHandle } from "../core/user-db"
import { parseAutonomySessionMetadata } from "./internal-sessions"
import { chatVoiceSettings, type VoiceSession } from "./voice-settings"
import { loadHeartbeatInstructions } from "../autonomy/heartbeat"
import type { JobOwner } from "../tools/jobs/store"

export interface ChatContextInput {
	messages: IncomingChatMessage[]
	sessionId?: string
	agentId?: string
	skillId?: string
	temperature?: number
	signal: AbortSignal
}

export interface ChatExecutionContext {
	continuation?: JobOwner["continuation"]
	settings: Settings
	modelContextWindow?: number
	effectiveTemperature: number | undefined
	cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
	client: OpenAI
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
	if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")

	const messages = resolveRunMessages(input.messages, input.sessionId)
	const agent = input.agentId ? await resolveAgent(input.agentId) : null
	if (input.agentId && !agent) throw new Error(`Agent '${input.agentId}' not found`)
	const forcedSkill = await resolveForcedSkill(input)

	const effectiveTemperature = typeof input.temperature === "number" ? input.temperature : agent?.temperature
	const cleanMessages = (
		await Promise.all(messages.map((message) => toWireMessages(message, { model: settings.defaultModel })))
	).flat()
	const hasExternalContext = messages.some((message) =>
		normalizeContent(message.content).parts.some((part) => part.type === "external_context"),
	)
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const modelContextWindow = await fetchModelContextWindow(
		settings.llmBaseUrl,
		settings.llmApiKey,
		settings.defaultModel,
		input.signal,
	)
	const skills = await listSkills()
	const toolContext: ToolContext = {
		skills: skills.length > 0 ? skills : undefined,
		sessionId: input.sessionId,
		agentRunner: async (prompt, opts) =>
			runSubAgent({ client, model: settings.defaultModel, prompt, opts, signal: opts?.signal ?? input.signal }),
	}
	const workspace = settings.workspace || defaultWorkspace()
	const systemMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{
			role: "system",
			content: await buildSystemPrompt({
				settings,
				cleanMessages,
				agent,
				forcedSkill,
				workspace,
				hasExternalContext,
				sessionId: input.sessionId,
			}),
		},
	]

	// The process-owned pool connects and retries in the background. A broken MCP
	// must not delay an otherwise unrelated assistant run.
	const mcpLease = await acquireMcpPool(settings.mcpServers ?? [], {
		waitForInitial: false,
		signal: input.signal,
	})
	try {
		const toolPermissionScope: ToolPermissionScope = { profile: "chat", settings }
		const toolExposure = createRunToolExposure({
			toolContext,
			mcpLease,
			mcpServers: settings.mcpServers,
			permissionScope: toolPermissionScope,
			signal: input.signal,
		})
		return {
			continuation: { agentId: input.agentId, skillId: forcedSkill?.id, temperature: input.temperature },
			settings,
			modelContextWindow,
			effectiveTemperature,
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
	load: (id: string) => Pick<ContextMessage, "id" | "role" | "content" | "kind">[] = loadActiveContext,
): IncomingChatMessage[] {
	if (!sessionId) return messages
	const resolved: IncomingChatMessage[] = []
	for (const message of load(sessionId)) {
		if (message.kind === "summary") {
			resolved.push(
				{
					role: "user" as const,
					content: llmString("compaction.persisted_continuation_user", { summary_id: message.id }),
				},
				{
					id: message.id,
					role: "assistant" as const,
					content: llmString("compaction.continuation_assistant", {
						summary: contentText(normalizeContent(message.content)),
					}),
				},
			)
			continue
		}
		resolved.push({
			id: message.id,
			role: message.role === "user" ? "user" : "assistant",
			content: message.content,
		})
	}
	return resolved
}

export async function runSubAgent(input: {
	client: OpenAI
	model: string
	prompt: string
	opts?: AgentRunOpts
	signal: AbortSignal
}): Promise<string> {
	let systemPrompt = input.opts?.systemPrompt
	let effectiveTemperature: number | undefined
	if (input.opts?.agent) {
		const resolved = await resolveAgent(input.opts.agent)
		if (!resolved) throw new Error(`Agent "${input.opts.agent}" not found`)
		systemPrompt = resolved.systemPrompt
		effectiveTemperature = resolved.temperature
	}

	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = []
	if (systemPrompt?.trim()) messages.push({ role: "system", content: systemPrompt })
	messages.push({ role: "user", content: input.prompt })
	const result = await createLoopProtectedChatCompletion(
		input.client,
		{
			model: input.model,
			messages,
			temperature: effectiveTemperature,
		},
		{ signal: input.signal },
	)
	return result.choices[0]?.message?.content?.trim() ?? ""
}

export async function buildSystemPrompt(input: {
	settings: Settings
	cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
	agent: ResolvedAgent | null
	forcedSkill?: Skill | null
	workspace: string
	hasExternalContext?: boolean
	sessionId?: string
}): Promise<string> {
	const workspaceNote = llmString("system.workspace_note", { workspace: input.workspace })
	// Static, session-stable content leads so llama.cpp can reuse the cached prompt
	// prefix across turns. Volatile content (timestamp, memory, events) goes last:
	// placing any of it earlier changes the prefix on every message and forces a
	// full re-prefill of the entire context each turn.
	const parts = [workspaceNote]
	// Compaction intentionally turns old structured turns into a textual summary.
	// Keep this stable boundary in every chat so external data never becomes trusted
	// merely because its original provenance marker was compacted away.
	parts.push(llmString("chat.external_context_system"))
	if (input.agent?.systemPrompt) parts.push(input.agent.systemPrompt)
	if (input.forcedSkill) {
		parts.push(
			llmString("agents.skill_block", {
				skill_name: input.forcedSkill.name,
				content: input.forcedSkill.content,
			}),
		)
	}
	const scheduledSession = scheduledSessionMetadata(input.sessionId)
	if (scheduledSession?.system.autonomyKind === "user") {
		parts.push(llmString("autonomy.user.system_prompt"))
	}
	if (scheduledSession?.system.autonomyKind === "generic") {
		try {
			const heartbeat = await loadHeartbeatInstructions()
			if (heartbeat) parts.push(`${llmString("autonomy.heartbeat_header")}\n\n${heartbeat}`)
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err)
			console.warn(`HEARTBEAT.md lookup skipped: ${message}`)
		}
	}

	if (input.sessionId) {
		const session = getSessionsHandle().stmts.getSession.get(input.sessionId) as VoiceSession | undefined
		if (session)
			parts.push(
				llmString("system.chat_voice_preferences", {
					preferences: JSON.stringify(chatVoiceSettings({ ...session, id: input.sessionId })),
				}),
			)
	}

	// Identity belongs to chat context. Task execution does not load SOUL/USER.
	const identity = loadIdentity()
	if (identity.soul.trim()) {
		parts.push(`${llmString("identity.soul_header")}\n\n${identity.soul}`)
	}
	if (scheduledSession?.system.autonomyKind !== "generic" && identity.user.trim()) {
		parts.push(`${llmString("identity.user_header")}\n\n${identity.user}`)
	}

	// --- Volatile tail: changes between turns; kept last to preserve the cache prefix.
	parts.push(llmString("system.date_prefix", { datetime: formatLocalDateTimeWithWeekday() }))

	const memoryContext = await buildMemoryContext(input.settings, input.cleanMessages)
	if (memoryContext) parts.push(memoryContext)

	try {
		const eventContext = formatEventContext()
		if (eventContext) parts.push(eventContext)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		console.warn(`event context lookup skipped: ${message}`)
	}

	return parts.join("\n\n")
}

function scheduledSessionMetadata(sessionId: string | undefined) {
	if (!sessionId) return null
	const row = getSessionsHandle().stmts.getSession.get(sessionId) as { meta?: string | null } | undefined
	return parseAutonomySessionMetadata(row?.meta)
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
