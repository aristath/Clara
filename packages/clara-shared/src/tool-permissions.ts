import type {
	ToolPermissionProfileId,
	ToolPermissionProfileOption,
	ToolPermissionProfileSettings,
	ToolPermissionsSettings,
	ToolPermissionValue,
	ToolExposureValue,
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
		"inner_thought_return",
		"inner_thought_terminate",
		"inner_thought_source",
	])
		tools[name] =
			name === "inner_thought_start"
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
				"media_stitch_videos",
				"generate_video",
			])
				tools[name] = "deny"
	}
	return {
		default: "allow",
		tools,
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
			...(isRecord(rawProfile.exposure)
				? {
						exposure: Object.fromEntries(
							Object.entries(rawProfile.exposure)
								.filter(
									([name, value]) => name.trim() && (value === "exposed" || value === "discoverable"),
								)
								.map(([name, value]) => [name.trim(), value as ToolExposureValue]),
						),
					}
				: {}),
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

export function toolExposureFor(
	settings: { toolPermissions?: ToolPermissionsSettings | null | undefined },
	profile: ToolPermissionProfileId,
	name: string,
): ToolExposureValue {
	const explicit = normalizeToolPermissions(settings.toolPermissions).profiles[profile]?.exposure?.[name]
	if (explicit) return explicit
	return profile !== "playbooks" &&
		[
			"presence_write",
			"display_set",
			"display_attention",
			"display_status",
			"inner_thought_terminate",
			"generate_image",
			"edit_image",
		].includes(name)
		? "exposed"
		: "discoverable"
}
