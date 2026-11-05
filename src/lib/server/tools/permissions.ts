import type { Settings, ToolPermissionProfileId } from "$lib/types/settings"
import { toolPolicy } from "../chat/tool-policy"

export interface ToolPermissionScope {
	profile: ToolPermissionProfileId
	settings: Pick<Settings, "toolPermissions">
	sessionId?: string
}
export function assertToolAllowed(scope: ToolPermissionScope | undefined, toolName: string): void {
	toolPolicy("authorize", scope, { name: toolName })
}

/** Profile-only capability hints retain their existing distinction from execution authorization. */
export function permittedTools(scope: ToolPermissionScope | undefined, names: readonly string[]): string[] {
	return toolPolicy("permitted", scope, { names })
}
