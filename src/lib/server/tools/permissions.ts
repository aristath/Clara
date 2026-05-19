import type OpenAI from "openai"
import type { Settings, ToolPermissionProfileId } from "$lib/types/settings"
import { isToolAllowed, TOOL_PERMISSION_PROFILES } from "$lib/tool-permissions"

export interface ToolPermissionScope {
	profile: ToolPermissionProfileId
	settings: Pick<Settings, "toolPermissions">
}

export function filterToolsForProfile(
	tools: OpenAI.Chat.ChatCompletionTool[],
	scope?: ToolPermissionScope,
): OpenAI.Chat.ChatCompletionTool[] {
	if (!scope) return tools
	return tools.filter((tool) => tool.type !== "function" || isToolAllowed(scope.settings, scope.profile, tool.function.name))
}

export function assertToolAllowed(scope: ToolPermissionScope | undefined, toolName: string): void {
	if (!scope || isToolAllowed(scope.settings, scope.profile, toolName)) return
	throw new Error(`Tool "${toolName}" is denied for ${profileLabel(scope.profile)}.`)
}

function profileLabel(profile: ToolPermissionProfileId): string {
	return TOOL_PERMISSION_PROFILES.find((option) => option.id === profile)?.label ?? profile
}
