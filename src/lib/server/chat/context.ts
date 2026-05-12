import type OpenAI from "openai"
import { normalizeRunMode, runModeInstruction, type RunMode } from "$lib/run-mode"
import { loadSettings } from "../core/settings"
import { defaultWorkspace, expandSettings } from "../core/workspace"
import { loadIdentity } from "../core/identity"
import { currentUserId, userDataDir } from "../core/users"
import { resolveAgent } from "../instructions/agents"
import { listSkills } from "../instructions/skills"
import { createLLMClient } from "../integrations/llm"
import { getOrCreatePool } from "../integrations/mcp-pool"
import { toOpenAITools, type MCPClientHandle } from "../integrations/mcp"
import { getBuiltinToolDefinitions, type AgentRunOpts, type ToolContext } from "../tools/registry"
import type { Settings } from "$lib/types/settings"
import type { ResolvedAgent } from "$lib/types/agents"
import { formatLocalDateTime } from "$lib/local-datetime"
import { buildMemoryContext } from "../memory/context"
import { formatWorkingMemoryContext } from "../memory/working-memory"
import { toOpenAIMessage, type IncomingChatMessage } from "./messages"

export interface ChatContextInput {
	messages: IncomingChatMessage[]
	agentId?: string
	temperature?: number
	runMode: RunMode
	signal: AbortSignal
}

export interface ChatExecutionContext {
	settings: Settings
	effectiveTemperature: number | undefined
	cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
	client: OpenAI
	mcpHandles: MCPClientHandle[]
	toolContext: ToolContext
	tools: OpenAI.Chat.ChatCompletionTool[]
	workspace: string
	systemMessages: OpenAI.Chat.ChatCompletionMessageParam[]
}

export async function prepareChatExecutionContext(input: ChatContextInput): Promise<ChatExecutionContext> {
	const settings = expandSettings(await loadSettings())
	if (!settings.defaultModel) throw new Error("No model selected — configure one in settings")

	const agent = input.agentId ? await resolveAgent(input.agentId) : null
	if (input.agentId && !agent) throw new Error(`Agent '${input.agentId}' not found`)

	const effectiveTemperature = typeof input.temperature === "number" ? input.temperature : agent?.temperature
	const cleanMessages = await Promise.all(input.messages.map((message) => toOpenAIMessage(message, { model: settings.defaultModel })))
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const mcpHandles = await getOrCreatePool(settings.mcpServers ?? [])
	const skills = await listSkills()
	const toolContext: ToolContext = {
		skills: skills.length > 0 ? skills : undefined,
		agentRunner: async (prompt, opts) => runSubAgent({ client, model: settings.defaultModel, prompt, opts, signal: input.signal }),
	}
	const tools = [...getBuiltinToolDefinitions(toolContext), ...toOpenAITools(mcpHandles)]
	const workspace = settings.workspace || defaultWorkspace()
	const systemMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [{
		role: "system",
		content: await buildSystemPrompt({
			settings,
			cleanMessages,
			agent,
			runMode: normalizeRunMode(input.runMode),
			workspace,
		}),
	}]

	return {
		settings,
		effectiveTemperature,
		cleanMessages,
		client,
		mcpHandles,
		toolContext,
		tools,
		workspace,
		systemMessages,
	}
}

async function runSubAgent(input: {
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
	const result = await input.client.chat.completions.create({
		model: input.model,
		messages,
		temperature: effectiveTemperature,
	}, { signal: input.signal })
	return result.choices[0]?.message?.content?.trim() ?? ""
}

export async function buildSystemPrompt(input: {
	settings: Settings
	cleanMessages: OpenAI.Chat.ChatCompletionMessageParam[]
	agent: ResolvedAgent | null
	runMode: RunMode
	workspace: string
}): Promise<string> {
	const datePrefix = `Today's date and time is ${formatLocalDateTime()}.`
	const workspaceNote = `Your workspace is ${input.workspace}. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.`
	const imageNote = "When the user asks to edit an attached image, use the provided local_path for that image. Prefer edit_image for deterministic edits such as cropping, resizing, recoloring, compositing, annotation, cleanup, filters, and format conversion. Use attach_image for images created by other tools or scripts so the result is displayed in chat."
	const parts = [
		`${datePrefix}\n${workspaceNote}\n${imageNote}\n${runModeInstruction(input.runMode)}`,
	]
	if (input.agent?.systemPrompt) parts.push(input.agent.systemPrompt)

	const memoryContext = await buildMemoryContext(input.settings, input.cleanMessages)
	if (memoryContext) parts.push(memoryContext)

	try {
		const workingMemoryContext = await formatWorkingMemoryContext(currentUserId(), { settings: input.settings })
		if (workingMemoryContext) parts.push(workingMemoryContext)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		console.warn(`working memory context lookup skipped: ${message}`)
	}

	// Identity belongs to chat context. Task execution does not load SOUL/USER.
	const identity = await loadIdentity()
	if (identity.soul.trim()) {
		parts.push(`# SOUL.md — your identity (stored at ${userDataDir()}/identity/SOUL.md; use this exact path to read or edit it)\n\n${identity.soul}`)
	}
	if (identity.user.trim()) {
		parts.push(`# USER.md — what you know about the user (stored at ${userDataDir()}/identity/USER.md; use this exact path to read or edit it)\n\n${identity.user}`)
	}

	return parts.join("\n\n")
}
