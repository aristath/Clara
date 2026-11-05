import { isLegacyMemory, legacyMemoryToolNames } from "../memory/active"
import { isInnerProfile } from "@clara/shared"
import { assertToolAllowed } from "./permissions"
import { loadSettings } from "../core/settings"
import type OpenAI from "openai"
import { subconsciousTopicTools } from "./subconscious-topics"
import { autonomyTools } from "./autonomy"
import { followUpTools } from "./follow-up"
import { innerVoiceTools } from "./inner-voice"
import { presenceTools } from "./presence"
import { automationTools } from "./automations"
import { eventTools } from "./events"
import { chatTools } from "./chat"
import { chatFileTools } from "./chat-files"
import { contentTools } from "./content"
import { cookingTools } from "./cooking"
import { subconciousTools } from "./subconcious"
import { callContextualTool, getContextualToolDefinitions } from "./contextual"
import { filesystemTools } from "./filesystem"
import { documentationTools } from "./docs"
import { imageTools } from "./images"
import { videoTools } from "./videos"
import { mediaTools } from "./media"
import { recognitionTools } from "./recognition"
import { speechTools } from "./speech"
import { soundTools } from "./sounds"
import { markdownMemoryTools } from "./markdown-memory"
import { memoryTools } from "./memory"
import { notificationTools } from "./notifications"
import { scratchpadTools } from "./scratchpad"
import { workingMemoryTools } from "./working-memory"
import { shellTools } from "./shell"
import { playbookTools } from "./playbooks"
import { todoTools } from "./todos"
import { toolJobTools } from "./jobs"
import { loopTools } from "./loops"
import { displayTools } from "./display"
import { lightingTools } from "./lighting"
import { type BuiltinTool, type ToolContext, type ToolResult } from "./types"
import { DEFAULT_REASONING_LEVELS, LOCAL_DATETIME_FORMAT } from "@clara/shared"
import { applyLlmStringsToToolDefinition } from "../llm/strings"
import type { ToolCatalogItem } from "$lib/types/tools"
import { normalizeToolArguments } from "./argument-normalization"
import { toolExecutionPolicy } from "./execution-policy"
import { releaseGpuForMedia } from "../integrations/subconcious"

export type { AgentRunOpts, BuiltinTool, ToolContext, ToolResult } from "./types"

const tools: BuiltinTool[] = [
	...followUpTools,
	...autonomyTools,
	...subconsciousTopicTools,
	...innerVoiceTools,
	...presenceTools,
	...loopTools,
	...lightingTools,
	...displayTools,
	...toolJobTools,
	...filesystemTools,
	...documentationTools,
	...scratchpadTools,
	...workingMemoryTools,
	...shellTools,
	...contentTools,
	...cookingTools,
	...subconciousTools,
	...automationTools,
	...eventTools,
	...todoTools,
	...notificationTools,
	...markdownMemoryTools,
	...memoryTools,
	...chatTools,
	...chatFileTools,
	...playbookTools,
	...imageTools,
	...videoTools,
	...mediaTools,
	...speechTools,
	...soundTools,
	...recognitionTools,
]

const toolByName = buildToolIndex(tools)

const toolCategories: Record<string, string> = {
	autonomy_rest: "Autonomy",
	subconscious_topics: "Subconscious topics",
	chat_follow_up: "Chat",
	inner_thought_start: "Inner voice",
	inner_thought_sessions: "Inner voice",
	inner_thought_return: "Inner voice",
	inner_thought_terminate: "Inner voice",
	inner_thought_source: "Inner voice",
	presence_write: "Presence",
	presence_read: "Presence",
	foreach: "Loops",
	select_identity_references: "Media",
	repeat: "Loops",
	loop_results: "Loops",
	tool_job_status: "Tool jobs",
	tool_job_wait: "Tool jobs",
	tool_job_cancel: "Tool jobs",
	read_tool_result: "Tool jobs",
	read_file: "Files",
	list_docs: "Documentation",
	read_doc: "Documentation",
	chat_read_file: "Chat files",
	chat_write_file: "Chat files",
	chat_list_files: "Chat files",
	chat_search_files: "Chat files",
	write_file: "Files",
	list_directory: "Files",
	scratchpad_read: "Scratchpad",
	scratchpad_write: "Scratchpad",
	scratchpad_list: "Scratchpad",
	scratchpad_json_read: "Scratchpad",
	scratchpad_json_write: "Scratchpad",
	conversation_memory_read: "Conversation memory",
	conversation_memory_write: "Conversation memory",
	run_shell: "Shell",
	read_url: "Web",
	automation_add: "Automations",
	automation_change: "Automations",
	automation_archive: "Automations",
	automation_query: "Automations",
	automation_history: "Automations",
	event_item_add: "Events",
	event_item_change: "Events",
	event_item_remove: "Events",
	event_item_show: "Events",
	event_query: "Events",
	todo_add: "Todos",
	todo_change: "Todos",
	todo_complete: "Todos",
	todo_remove: "Todos",
	todo_show: "Todos",
	todo_query: "Todos",
	notify_user: "Notifications",
	memory_vocabulary: "Memory details",
	memory_graph: "Memory details",
	memory_create: "Memory",
	memory_list: "Memory",
	memory_search: "Memory",
	memory_read: "Memory",
	memory_update: "Memory",
	memory_delete: "Memory",
	create_chat: "Chat",
	search_previous_chats: "Chat",
	read_chat_messages: "Chat",
	next_chat_message: "Chat",
	generate_image: "Images",
	list_playbooks: "Playbooks",
	run_playbook: "Playbooks",
	read_playbook_run: "Playbooks",
	edit_image: "Images",
	attach_image: "Images",
	view_image: "Images",
	view_video: "Videos",
	generate_video: "Videos",
	save_media: "Media",
	media_list: "Media",
	get_available_assets_tags: "Media",
	media_get: "Media",
	media_extract_frames: "Media",
	media_stitch_videos: "Media",
	media_update: "Media",
	speech_inputs: "Voice",
	transcribe_audio: "Voice",
	listen_to_speech: "Voice",
	speech_voices: "Voice",
	create_speech_clone_prompt: "Voice",
	generate_speech: "Voice",
	sound_catalog: "Voice",
	play_sfx: "Voice",
	stop_sfx: "Voice",
	led_status: "Lighting",
	control_lighting: "Lighting",
	display_set: "Display",
	display_attention: "Display",
	display_status: "Display",
	led_set: "Lighting",
	led_animations: "Lighting",
	led_animation_save: "Lighting",
	led_animation_play: "Lighting",
	led_stop: "Lighting",
	spawn_agent: "Context",
	spawn_clara_agent: "Context",
	consult_magi: "Context",
	load_skill: "Context",
	propose_identity_edit: "Identity",
	read_identity: "Identity",
	cooking_ingredient_search: "Cooking",
	cooking_ingredient_profile: "Cooking",
	cooking_neighbors: "Cooking",
	cooking_find_pairings: "Cooking",
	cooking_pairing_score: "Cooking",
	cooking_dish_analysis: "Cooking",
	cooking_compare_perspectives: "Cooking",
	cooking_morph: "Cooking",
	cooking_pareto_navigate: "Cooking",
	cooking_list_targets: "Cooking",
	cooking_closest_modes: "Cooking",
	cooking_cultural_profile: "Cooking",
	cooking_compare_targets: "Cooking",
}

export function getBuiltinToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	const legacyMemory = isLegacyMemory()
	const vars = {
		local_datetime_format: LOCAL_DATETIME_FORMAT,
		available_reasoning_levels: JSON.stringify(ctx?.reasoningLevels ?? DEFAULT_REASONING_LEVELS),
		available_skills: (ctx?.skills ?? []).map((s) => `- ${s.name}: ${s.description}`).join("\n"),
	}
	return [
		...tools.flatMap((tool) => {
			if (legacyMemoryToolNames.has(tool.name) && !legacyMemory) return []
			let definition: OpenAI.Chat.ChatCompletionTool
			try {
				definition = ["generate_image", "edit_image", "generate_video"].includes(tool.name)
					? tool.definition
					: applyLlmStringsToToolDefinition(tool.definition, vars)
			} catch (error) {
				if (!["generate_image", "edit_image", "generate_video"].includes(tool.name)) throw error
				console.warn(`Media tool definition ${tool.name} unavailable:`, error)
				return []
			}
			if (tool.name === "run_playbook" && definition.type === "function") {
				const properties = definition.function.parameters?.properties as
					Record<string, Record<string, unknown>> | undefined
				const levels = ctx?.reasoningLevels ?? [...DEFAULT_REASONING_LEVELS]
				if (properties?.reasoning_effort && levels.length) properties.reasoning_effort.enum = levels
			}
			return [definition]
		}),
		...getContextualToolDefinitions(ctx).map((tool) => applyLlmStringsToToolDefinition(tool, vars)),
	]
}

export function getBuiltinToolCatalog(
	ctx?: ToolContext,
	definitions = getBuiltinToolDefinitions(ctx),
): ToolCatalogItem[] {
	return definitions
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
	ctx?: ToolContext,
): Promise<string | ToolResult | null> {
	if (ctx?.profile && isInnerProfile(ctx.profile))
		assertToolAllowed({ profile: ctx.profile, sessionId: ctx.sessionId, settings: await loadSettings() }, name)
	const tool = toolByName.get(name)
	if (tool) {
		if (legacyMemoryToolNames.has(name) && !isLegacyMemory())
			throw new Error("Legacy memory tools are disabled. Use Songya.")
		if (toolExecutionPolicy(name).resource === "gpu") await releaseGpuForMedia(ctx?.signal)
		const schema = tool.definition.type === "function" ? tool.definition.function.parameters : undefined
		return await tool.execute(normalizeToolArguments(args, schema), ctx)
	}
	const contextual = getContextualToolDefinitions(ctx).find(
		(definition) => definition.type === "function" && definition.function.name === name,
	)
	const schema = contextual?.type === "function" ? contextual.function.parameters : undefined
	return callContextualTool(name, normalizeToolArguments(args, schema), ctx)
}

function buildToolIndex(toolList: BuiltinTool[]): Map<string, BuiltinTool> {
	const index = new Map<string, BuiltinTool>()
	for (const tool of toolList) {
		if (index.has(tool.name)) throw new Error(`Duplicate builtin tool registered: ${tool.name}`)
		index.set(tool.name, tool)
	}
	return index
}
