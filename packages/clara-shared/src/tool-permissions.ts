import type {
	ToolPermissionProfileId,
	ToolPermissionProfileOption,
	ToolPermissionProfileSettings,
	ToolPermissionsSettings,
	ToolPermissionValue,
} from "./types.ts"

export const TOOL_PERMISSION_PROFILES: ToolPermissionProfileOption[] = [
	{
		id: "chat",
		label: "Chat",
		description: "Foreground Clara conversations and normal user-driven tool use.",
	},
	{
		id: "playbooks",
		label: "Playbooks",
		description: "Playbook prompt, MAGI, condition, and deterministic tool steps.",
	},
	{
		id: "inner_thought",
		label: "Inner thoughts",
		description: "Private thought sessions originating in a conversation.",
	},
	{ id: "inner_autonomy", label: "Self-directed time", description: "Clara's independent private thinking." },
]

export const TOOL_PERMISSION_PROFILE_IDS = TOOL_PERMISSION_PROFILES.map((profile) => profile.id)

export function isInnerProfile(
	profile: ToolPermissionProfileId | undefined,
): profile is "inner_thought" | "inner_autonomy" {
	return profile === "inner_thought" || profile === "inner_autonomy"
}

export function defaultToolPermissionProfile(profile: ToolPermissionProfileId): ToolPermissionProfileSettings {
	const tools: Record<string, ToolPermissionValue> = {}
	for (const name of [
		"inner_thought_start",
		"call_subconcious",
		"inner_thought_return",
		"inner_thought_terminate",
		"inner_thought_source",
	])
		tools[name] =
			name === "inner_thought_start" || name === "call_subconcious"
				? profile === "chat"
					? "allow"
					: "deny"
				: profile === "inner_thought"
					? "allow"
					: "deny"
	tools.inner_thought_sessions = profile === "inner_autonomy" ? "allow" : "deny"
	if (isInnerProfile(profile)) {
		for (const name of [
			"write_file",
			"run_shell",
			"chat_write_file",
			"scratchpad_write",
			"scratchpad_json_write",
			"shortcode_recipes",
			"generate_speech",
			"play_sfx",
			"stop_sfx",
		])
			tools[name] = "deny"
		if (profile === "inner_thought")
			for (const name of [
				"autonomy_rest",
				"create_chat",
				"notify_user",
				"display_set",
				"display_attention",
				"generate_image",
				"edit_image",
				"generate_comic_strip",
				"generate_video",
				"generate_clara_animation",
			])
				tools[name] = "deny"
	}
	return {
		default: "allow",
		tools,
		...(isInnerProfile(profile)
			? {
					shortcodes: {
						speak: "deny",
						...(profile === "inner_thought"
							? { image: "deny", rest: "deny", display: "deny", attention: "deny" }
							: {}),
					},
				}
			: {}),
	}
}

export function defaultToolPermissions(): ToolPermissionsSettings {
	return {
		profiles: Object.fromEntries(
			TOOL_PERMISSION_PROFILE_IDS.map((profile) => [profile, defaultToolPermissionProfile(profile)]),
		),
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
			...(rawProfile.shortcodes || fallback.shortcodes
				? { shortcodes: normalizeToolMap(rawProfile.shortcodes, fallback.shortcodes ?? {}) }
				: {}),
		}
	}

	return { profiles }
}

export function isShortcodeAllowed(
	settings: { toolPermissions?: ToolPermissionsSettings },
	profile: ToolPermissionProfileId,
	name: string,
): boolean {
	return normalizeToolPermissions(settings.toolPermissions).profiles[profile]?.shortcodes?.[name] !== "deny"
}

export function toolPermissionFor(
	settings: { toolPermissions?: ToolPermissionsSettings | null | undefined },
	profile: ToolPermissionProfileId,
	toolName: string,
): ToolPermissionValue {
	const permissions = normalizeToolPermissions(settings.toolPermissions)
	const profileSettings = permissions.profiles[profile] ?? defaultToolPermissionProfile(profile)
	const parent = (
		{
			memory_search: "memory_query",
			memory_read: "memory_record",
			memory_update: "memory_record",
			memory_delete: "memory_record",
		} as Record<string, string>
	)[toolName]
	if (parent) {
		if (profileSettings.tools[parent] === "deny") return "deny"
		return profileSettings.tools[toolName] ?? profileSettings.tools[parent] ?? profileSettings.default
	}
	return profileSettings.tools[toolName] ?? profileSettings.default
}

export function isToolAllowed(
	settings: { toolPermissions?: ToolPermissionsSettings | null | undefined },
	profile: ToolPermissionProfileId,
	toolName: string,
): boolean {
	return toolPermissionFor(settings, profile, toolName) === "allow"
}

function normalizeToolMap(
	rawTools: unknown,
	fallback: Record<string, ToolPermissionValue>,
): Record<string, ToolPermissionValue> {
	const tools: Record<string, ToolPermissionValue> = { ...fallback }
	if (!isRecord(rawTools)) return tools
	for (const [name, value] of Object.entries(rawTools)) {
		const trimmed = name.trim()
		if (!trimmed) continue
		const permission = maybePermissionValue(value)
		if (permission) tools[trimmed] = permission
	}
	return tools
}

function permissionValue(value: unknown, fallback: ToolPermissionValue): ToolPermissionValue {
	return maybePermissionValue(value) ?? fallback
}

function maybePermissionValue(value: unknown): ToolPermissionValue | null {
	return value === "allow" || value === "deny" ? value : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
