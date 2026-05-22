import type {
	ToolPermissionProfileId,
	ToolPermissionProfileSettings,
	ToolPermissionsSettings,
	ToolPermissionValue,
} from "$lib/types/settings"

export interface ToolPermissionProfileOption {
	id: ToolPermissionProfileId
	label: string
	description: string
}

export const TOOL_PERMISSION_PROFILES: ToolPermissionProfileOption[] = [
	{
		id: "chat",
		label: "Chat",
		description: "Foreground Clara conversations and normal user-driven tool use.",
	},
	{
		id: "generic_autonomy",
		label: "Generic Autonomy",
		description: "Quiet self-directed Clara moments.",
	},
	{
		id: "user_autonomy",
		label: "User Autonomy",
		description: "Idle turns for reminders, pending tasks, and user-relevant notifications.",
	},
]

export const TOOL_PERMISSION_PROFILE_IDS = TOOL_PERMISSION_PROFILES.map((profile) => profile.id)

const GENERIC_AUTONOMY_ALLOWED_TOOLS = [
	"avatar_list_expressions",
	"avatar_set_expression",
	"click_by_uid",
	"close",
	"display_surface",
	"fill_by_uid",
	"load_skill",
	"list_memories",
	"navigate_page",
	"query_memory_ids",
	"read_url",
	"remember_memory",
	"screenshot_page",
	"scratchpad_json_read",
	"scratchpad_json_write",
	"scratchpad_list",
	"scratchpad_read",
	"scratchpad_write",
	"search_memories",
	"search_previous_chats",
	"take_snapshot",
]

const USER_AUTONOMY_ALLOWED_TOOLS = [
	"avatar_list_expressions",
	"avatar_set_expression",
	"list_memories",
	"list_tasks",
	"notify_user",
	"query_memory_ids",
	"read_task_run",
	"scratchpad_json_read",
	"scratchpad_list",
	"scratchpad_read",
	"search_memories",
	"search_previous_chats",
	"update_memory",
]

export function defaultToolPermissionProfile(profile: ToolPermissionProfileId): ToolPermissionProfileSettings {
	if (profile === "generic_autonomy") {
		return {
			default: "deny",
			tools: Object.fromEntries(GENERIC_AUTONOMY_ALLOWED_TOOLS.map((tool) => [tool, "allow" as const])),
		}
	}
	if (profile === "user_autonomy") {
		return {
			default: "deny",
			tools: Object.fromEntries(USER_AUTONOMY_ALLOWED_TOOLS.map((tool) => [tool, "allow" as const])),
		}
	}
	return {
		default: "allow",
		tools: {},
	}
}

export function defaultToolPermissions(): ToolPermissionsSettings {
	return {
		profiles: Object.fromEntries(
			TOOL_PERMISSION_PROFILE_IDS.map((profile) => [profile, defaultToolPermissionProfile(profile)]),
		) as Record<ToolPermissionProfileId, ToolPermissionProfileSettings>,
	}
}

export function normalizeToolPermissions(input: unknown): ToolPermissionsSettings {
	const raw = isRecord(input) ? input : {}
	const rawProfiles = isRecord(raw.profiles) ? raw.profiles : {}
	const defaults = defaultToolPermissions()
	const profiles: Partial<Record<ToolPermissionProfileId, ToolPermissionProfileSettings>> = {}

	for (const profile of TOOL_PERMISSION_PROFILE_IDS) {
		const rawProfile = isRecord(rawProfiles[profile]) ? rawProfiles[profile] : {}
		const fallback = defaults.profiles[profile] ?? defaultToolPermissionProfile(profile)
		profiles[profile] = {
			default: permissionValue(rawProfile.default, fallback.default),
			tools: normalizeToolMap(rawProfile.tools, fallback.tools),
		}
	}

	return { profiles }
}

export function toolPermissionFor(
	settings: { toolPermissions?: ToolPermissionsSettings | null | undefined },
	profile: ToolPermissionProfileId,
	toolName: string,
): ToolPermissionValue {
	const permissions = normalizeToolPermissions(settings.toolPermissions)
	const profileSettings = permissions.profiles[profile] ?? defaultToolPermissionProfile(profile)
	return profileSettings.tools[toolName] ?? profileSettings.default
}

export function isToolAllowed(
	settings: { toolPermissions?: ToolPermissionsSettings | null | undefined },
	profile: ToolPermissionProfileId,
	toolName: string,
): boolean {
	return toolPermissionFor(settings, profile, toolName) === "allow"
}

function normalizeToolMap(rawTools: unknown, fallback: Record<string, ToolPermissionValue>): Record<string, ToolPermissionValue> {
	const tools: Record<string, ToolPermissionValue> = { ...fallback }
	if (!isRecord(rawTools)) return tools
	for (const [name, value] of Object.entries(rawTools)) {
		const trimmed = name.trim()
		if (!trimmed) continue
		tools[trimmed] = permissionValue(value, tools[trimmed] ?? "deny")
	}
	return tools
}

function permissionValue(value: unknown, fallback: ToolPermissionValue): ToolPermissionValue {
	return value === "allow" || value === "deny" ? value : fallback
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
