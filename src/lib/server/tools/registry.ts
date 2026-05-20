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
import { surfaceTools } from "./surface"
import { taskTools } from "./tasks"
import { toolResultToText, type BuiltinTool, type ToolContext } from "./types"
import { LOCAL_DATETIME_FORMAT } from "$lib/local-datetime"
import { applyLlmStringsToToolDefinition } from "../llm/strings"
import type { ToolCatalogItem } from "$lib/types/tools"

export type { AgentRunOpts, BuiltinTool, ToolContext, ToolResult } from "./types"

const tools: BuiltinTool[] = [
	...filesystemTools,
	...scratchpadTools,
	...shellTools,
	...contentTools,
	...browserTools,
	...avatarTools,
	...surfaceTools,
	...notificationTools,
	...memoryTools,
	...chatTools,
	...taskTools,
	...imageTools,
]

const toolByName = buildToolIndex(tools)

const toolCategories: Record<string, string> = {
	read_file: "Files",
	write_file: "Files",
	list_directory: "Files",
	scratchpad_read: "Scratchpad",
	scratchpad_write: "Scratchpad",
	scratchpad_list: "Scratchpad",
	scratchpad_json_read: "Scratchpad",
	scratchpad_json_write: "Scratchpad",
	scratchpad_queue_push: "Scratchpad",
	scratchpad_queue_claim: "Scratchpad",
	scratchpad_queue_complete: "Scratchpad",
	run_shell: "Shell",
	read_url: "Web",
	browser_open: "Browser",
	browser_observe: "Browser",
	browser_click: "Browser",
	browser_type: "Browser",
	browser_press: "Browser",
	browser_upload_file: "Browser",
	browser_screenshot: "Browser",
	browser_close: "Browser",
	avatar_list_expressions: "Avatar",
	avatar_set_expression: "Avatar",
	display_surface: "Surface",
	notify_user: "Notifications",
	remember_memory: "Memory",
	search_memories: "Memory",
	list_memories: "Memory",
	query_memory_ids: "Memory",
	update_memory: "Memory",
	delete_memory: "Memory",
	search_previous_chats: "Chat",
	list_tasks: "Tasks",
	run_task: "Tasks",
	read_task_run: "Tasks",
	edit_image: "Images",
	attach_image: "Images",
	spawn_agent: "Context",
	load_skill: "Context",
}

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

export function getBuiltinToolCatalog(ctx?: ToolContext): ToolCatalogItem[] {
	return getBuiltinToolDefinitions(ctx)
		.filter((tool) => tool.type === "function")
		.map((tool) => ({
			name: tool.function.name,
			description: tool.function.description ?? "",
			category: toolCategories[tool.function.name] ?? "Other",
			source: "builtin" as const,
		}))
		.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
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
