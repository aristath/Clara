import type OpenAI from "openai"
import { avatarTools } from "./avatar"
import { browserTools } from "./browser"
import { chatTools } from "./chat"
import { contentTools } from "./content"
import { callContextualTool, getContextualToolDefinitions } from "./contextual"
import { filesystemTools } from "./filesystem"
import { imageTools } from "./images"
import { memoryTools } from "./memory"
import { notificationTools } from "./notifications"
import { scratchpadTools } from "./scratchpad"
import { shellTools } from "./shell"
import { taskTools } from "./tasks"
import { toolResultToText, type BuiltinTool, type ToolContext } from "./types"
import { LOCAL_DATETIME_FORMAT } from "$lib/local-datetime"
import { applyLlmStringsToToolDefinition } from "../llm/strings"

export type { AgentRunOpts, BuiltinTool, ToolContext, ToolResult } from "./types"

const tools: BuiltinTool[] = [
	...filesystemTools,
	...scratchpadTools,
	...shellTools,
	...contentTools,
	...browserTools,
	...avatarTools,
	...notificationTools,
	...memoryTools,
	...chatTools,
	...taskTools,
	...imageTools,
]

const toolByName = buildToolIndex(tools)

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const vars = {
		local_datetime_format: LOCAL_DATETIME_FORMAT,
		available_skills: (ctx?.skills ?? []).map((s) => `- ${s.name}: ${s.description}`).join("\n"),
	}
	return [
		...tools.map((tool) => applyLlmStringsToToolDefinition(tool.definition, vars)),
		...getContextualToolDefinitions(ctx).map((tool) => applyLlmStringsToToolDefinition(tool, vars)),
	]
}

export async function callBuiltinTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext
): Promise<string | null> {
	const contextualResult = await callContextualTool(name, args, ctx)
	if (contextualResult !== null) return contextualResult

	const tool = toolByName.get(name)
	if (!tool) return null
	return toolResultToText(await tool.execute(args, ctx))
}

function buildToolIndex(toolList: BuiltinTool[]): Map<string, BuiltinTool> {
	const index = new Map<string, BuiltinTool>()
	for (const tool of toolList) {
		if (index.has(tool.name)) throw new Error(`Duplicate builtin tool registered: ${tool.name}`)
		index.set(tool.name, tool)
	}
	return index
}
