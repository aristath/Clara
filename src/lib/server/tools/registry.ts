import { isInnerProfile } from "@clara/shared"
import { assertToolAllowed } from "./permissions"
import { loadSettings } from "../core/settings"
import type OpenAI from "openai"
import { autonomyTools } from "./autonomy"
import { innerVoiceTools } from "./inner-voice"
import { presenceTools } from "./presence"
import { shortcodeTools } from "./shortcodes"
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
import { comicStripTools } from "./comic-strips"
import { videoTools } from "./videos"
import { mediaTools } from "./media"
import { recognitionTools } from "./recognition"
import { speechTools } from "./speech"
import { breathingTools } from "./breathing"
import { soundTools } from "./sounds"
import { himalayaTools, himalayaCategory } from "./himalaya"
import { markdownMemoryTools } from "./markdown-memory"
import { notificationTools } from "./notifications"
import { phoneNotificationTools } from "./phone-notifications"
import { phoneDeviceTools } from "./phone-device"
import { phoneContactTools } from "./phone-contacts"
import { phoneContextTools } from "./phone-context"
import { phoneHealthTools } from "./phone-health"
import { scratchpadTools } from "./scratchpad"
import { workingMemoryTools } from "./working-memory"
import { shellTools } from "./shell"
import { statusTools } from "./status"
import { playbookTools } from "./playbooks"
import { todoTools } from "./todos"
import { toolJobTools } from "./jobs"
import { loopTools } from "./loops"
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
	...autonomyTools,
	...innerVoiceTools,
	...shortcodeTools,
	...presenceTools,
	...loopTools,
	...lightingTools,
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
	...statusTools,
	...notificationTools,
	...phoneNotificationTools,
	...phoneDeviceTools,
	...phoneContactTools,
	...phoneContextTools,
	...phoneHealthTools,
	...markdownMemoryTools,
	...chatTools,
	...chatFileTools,
	...playbookTools,
	...imageTools,
	...videoTools,
	...comicStripTools,
	...mediaTools,
	...speechTools,
	...breathingTools,
	...soundTools,
	...himalayaTools,
	...recognitionTools,
]

const toolByName = buildToolIndex(tools)

const toolCategories: Record<string, string> = {
	autonomy_rest: "Autonomy",
	inner_thought_start: "Inner voice",
	inner_thought_sessions: "Inner voice",
	inner_thought_return: "Inner voice",
	inner_thought_terminate: "Inner voice",
	inner_thought_source: "Inner voice",
	shortcode_recipes: "Shortcodes",
	presence_write: "Presence",
	presence_read: "Presence",
	foreach: "Loops",
	call_subconcious: "Models",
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
	set_status: "Status",
	notify_user: "Notifications",
	phone_notification_search: "Phone",
	phone_notification_digest: "Phone",
	phone_notification_remind: "Phone",
	phone_notification_action: "Phone",
	phone_notification_command_status: "Phone",
	phone_device_list: "Phone",
	phone_message_compose: "Phone",
	phone_call_prepare: "Phone",
	phone_call_place: "Phone",
	phone_alarm_set: "Phone",
	phone_timer_start: "Phone",
	phone_flashlight_set: "Phone",
	phone_volume_adjust: "Phone",
	phone_media_control: "Phone",
	phone_dnd_set: "Phone",
	phone_app_open: "Phone",
	phone_settings_open: "Phone",
	phone_link_open: "Phone",
	phone_email_compose: "Phone",
	phone_contact_open: "Phone",
	phone_document_open: "Phone",
	phone_clipboard_read: "Phone",
	phone_clipboard_write: "Phone",
	phone_accessibility_run: "Phone",
	phone_device_command_status: "Phone",
	phone_contact_search: "Phone",
	phone_contact_resolve: "Phone",
	phone_contact_duplicate_candidates: "Phone",
	phone_contact_create: "Phone",
	phone_contact_edit: "Phone",
	phone_contact_delete: "Phone",
	phone_person_link: "Phone",
	phone_location_current: "Phone",
	phone_context_history: "Phone",
	phone_device_context: "Phone",
	phone_place_list: "Phone",
	phone_place_save: "Phone",
	phone_place_remove: "Phone",
	phone_navigation_open: "Phone",
	phone_health_access: "Phone",
	phone_health_search: "Phone",
	phone_health_summary: "Phone",
	phone_health_record: "Phone",
	memory_record: "Memory",
	memory_query: "Memory",
	memory_vocabulary: "Memory",
	memory_graph: "Memory",
	create_chat: "Chat",
	search_previous_chats: "Chat",
	read_chat_messages: "Chat",
	generate_image: "Images",
	list_playbooks: "Playbooks",
	run_playbook: "Playbooks",
	read_playbook_run: "Playbooks",
	edit_image: "Images",
	attach_image: "Images",
	view_image: "Images",
	generate_comic_strip: "Comic strips",
	comic_strip_get: "Comic strips",
	generate_video: "Videos",
	generate_clara_animation: "Videos",
	save_media: "Media",
	media_list: "Media",
	get_available_assets_tags: "Media",
	media_get: "Media",
	media_update: "Media",
	speech_inputs: "Voice",
	transcribe_audio: "Voice",
	listen_to_speech: "Voice",
	speech_voices: "Voice",
	create_speech_clone_prompt: "Voice",
	generate_speech: "Voice",
	start_breathing: "Voice",
	stop_breathing: "Voice",
	breathing_presets: "Voice",
	sound_catalog: "Voice",
	play_sfx: "Voice",
	led_status: "Lighting",
	control_lighting: "Lighting",
	led_set: "Lighting",
	led_animations: "Lighting",
	led_animation_save: "Lighting",
	led_animation_play: "Lighting",
	led_stop: "Lighting",
	spawn_agent: "Context",
	load_skill: "Context",
	propose_identity_edit: "Identity",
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
	const vars = {
		local_datetime_format: LOCAL_DATETIME_FORMAT,
		available_reasoning_levels: JSON.stringify(ctx?.reasoningLevels ?? DEFAULT_REASONING_LEVELS),
		available_skills: (ctx?.skills ?? []).map((s) => `- ${s.name}: ${s.description}`).join("\n"),
	}
	return [
		...tools.map((tool) => {
			const definition = applyLlmStringsToToolDefinition(tool.definition, vars)
			if (tool.name === "run_playbook" && definition.type === "function") {
				const properties = definition.function.parameters?.properties as
					| Record<string, Record<string, unknown>>
					| undefined
				const levels = ctx?.reasoningLevels ?? [...DEFAULT_REASONING_LEVELS]
				if (properties?.reasoning_effort && levels.length) properties.reasoning_effort.enum = levels
			}
			return definition
		}),
		...getContextualToolDefinitions(ctx).map((tool) => applyLlmStringsToToolDefinition(tool, vars)),
	]
}

export function getBuiltinToolCatalog(ctx?: ToolContext): ToolCatalogItem[] {
	return getBuiltinToolDefinitions(ctx)
		.filter((tool) => tool.type === "function")
		.map((tool) => ({
			name: tool.function.name,
			description: tool.function.description ?? "",
			category: tool.function.name.startsWith("himalaya_")
				? himalayaCategory(tool.function.name)
				: (toolCategories[tool.function.name] ?? "Other"),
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
