import type {
	ToolPermissionProfileId,
	ToolPermissionProfileOption,
	ToolPermissionsSettings,
	ToolPermissionValue,
	ToolExposureValue,
	ToolCatalogItem,
} from "./types.js"
export declare const TOOL_PERMISSION_PROFILES: ToolPermissionProfileOption[]
export declare function toolPermissionFor(
	settings: { toolPermissions: ToolPermissionsSettings },
	profile: ToolPermissionProfileId,
	name: string,
): ToolPermissionValue
export declare function toolExposureFor(
	settings: { toolPermissions: ToolPermissionsSettings },
	tool: ToolCatalogItem | undefined,
): ToolExposureValue

export declare const TOOL_PERMISSION_PROFILE_IDS: ToolPermissionProfileId[]
