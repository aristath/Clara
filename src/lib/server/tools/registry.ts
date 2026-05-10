import type OpenAI from "openai"
import { browserTools } from "./browser"
import { chatTools } from "./chat"
import { contentTools } from "./content"
import { callContextualTool, getContextualToolDefinitions } from "./contextual"
import { filesystemTools } from "./filesystem"
import { imageTools } from "./images"
import { memoryTools } from "./memory"
import { notificationTools } from "./notifications"
import { researchTools } from "./research"
import { scratchpadTools } from "./scratchpad"
import { shellTools } from "./shell"
import { toolResultToText, type BuiltinTool, type ToolContext } from "./types"

export type { AgentRunOpts, BuiltinTool, TaskEnqueueOpts, ToolContext, ToolResult } from "./types"

const tools: BuiltinTool[] = [
	...filesystemTools,
	...scratchpadTools,
	...shellTools,
	...contentTools,
	...browserTools,
	...researchTools,
	...notificationTools,
	...memoryTools,
	...chatTools,
	...imageTools,
]

const toolByName = buildToolIndex(tools)

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	return [
		...tools.map((tool) => tool.definition),
		...getContextualToolDefinitions(ctx),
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
