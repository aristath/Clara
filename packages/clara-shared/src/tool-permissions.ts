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
]

export const TOOL_PERMISSION_PROFILE_IDS = TOOL_PERMISSION_PROFILES.map((profile) => profile.id)

export function defaultToolPermissionProfile(_profile: ToolPermissionProfileId): ToolPermissionProfileSettings {
	return {
		default: "allow",
		tools: {},
		common: [],
	}
}

export function defaultToolPermissions(): ToolPermissionsSettings {
	return {
		profiles: Object.fromEntries(
			TOOL_PERMISSION_PROFILE_IDS.map((profile) => [profile, defaultToolPermissionProfile(profile)]),
		),
	}
}

const legacyPlaybookTools = new Map([
	["list_tasks", "list_playbooks"],
	["run_task", "run_playbook"],
	["read_task_run", "read_playbook_run"],
])
function canonicalPlaybookToolName(name: string): string {
	return legacyPlaybookTools.get(name.trim()) ?? name.trim()
}

export function normalizeToolPermissions(input: unknown): ToolPermissionsSettings {
	const raw = isRecord(input) ? input : {}
	const rawProfiles = isRecord(raw.profiles) ? raw.profiles : {}
	const defaults = defaultToolPermissions()
	const profiles: Partial<Record<ToolPermissionProfileId, ToolPermissionProfileSettings>> = {}

	for (const profile of TOOL_PERMISSION_PROFILE_IDS) {
		const compatible = rawProfiles[profile] ?? (profile === "playbooks" ? rawProfiles.tasks : undefined)
		const rawProfile = isRecord(compatible) ? compatible : {}
		const fallback = defaults.profiles[profile] ?? defaultToolPermissionProfile(profile)
		profiles[profile] = {
			default: permissionValue(rawProfile.default, fallback.default),
			tools: normalizeToolMap(rawProfile.tools, fallback.tools),
			common: Array.isArray(rawProfile.common)
				? [
						...new Set(
							rawProfile.common.flatMap((name: unknown) =>
								typeof name === "string" && name.trim() ? [canonicalPlaybookToolName(name)] : [],
							),
						),
					]
				: [],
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

function normalizeToolMap(
	rawTools: unknown,
	fallback: Record<string, ToolPermissionValue>,
): Record<string, ToolPermissionValue> {
	const tools: Record<string, ToolPermissionValue> = { ...fallback }
	if (!isRecord(rawTools)) return tools
	for (const [name, value] of Object.entries(rawTools)) {
		const trimmed = canonicalPlaybookToolName(name)
		if (trimmed !== name.trim() && Object.hasOwn(rawTools, trimmed)) continue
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
