import profiles from "../../../../data/tools/profiles.json" with { type: "json" }
export const TOOL_PERMISSION_PROFILES = profiles
// These read the editable form. Actual access and exposure are resolved by Go.
export function toolPermissionFor(settings, profile, name) {
	const value = settings.toolPermissions.profiles[profile]
	return Object.hasOwn(value.tools, name) ? value.tools[name] : value.default
}
export function toolExposureFor(settings, tool) {
	return (tool && settings.toolPermissions.exposure?.[tool.name]) ?? tool?.defaultExposure
}

export const TOOL_PERMISSION_PROFILE_IDS = profiles.map((profile) => profile.id)
