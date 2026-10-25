import type OpenAI from "openai"
import type { Settings, ToolPermissionProfileId } from "$lib/types/settings"
import { TOOL_PERMISSION_PROFILES, isToolAllowed, isInnerProfile } from "@clara/shared"
import { ADVANCED_TOOL_NAMES, sessionAdvancedToolsEnabled } from "../chat/advanced-tools"
import { chatStore } from "../chat/file-store"
import { parseWorkerSessionMetadata } from "../chat/internal-sessions"

const PARENT_PRIVATE_CONTROLS = new Set([
	"inner_thought_return",
	"inner_thought_terminate",
	"inner_thought_source",
	"autonomy_rest",
	"display_set",
	"display_attention",
])

function privateWorker(scope: ToolPermissionScope): boolean {
	return (
		!!scope.sessionId &&
		isInnerProfile(scope.profile) &&
		parseWorkerSessionMetadata(chatStore().session(scope.sessionId)?.meta) !== null
	)
}

export interface ToolPermissionScope {
	profile: ToolPermissionProfileId
	settings: Pick<Settings, "toolPermissions">
	sessionId?: string
}

export function advancedToolsEnabled(scope: ToolPermissionScope | undefined): boolean {
	return (
		!scope ||
		scope.profile === "playbooks" ||
		isInnerProfile(scope.profile) ||
		sessionAdvancedToolsEnabled(scope.sessionId)
	)
}

export function filterToolsForProfile(
	tools: OpenAI.Chat.ChatCompletionTool[],
	scope?: ToolPermissionScope,
): OpenAI.Chat.ChatCompletionTool[] {
	if (!scope) return tools
	const advanced = advancedToolsEnabled(scope)
	const worker = privateWorker(scope)
	return tools.filter(
		(tool) =>
			tool.type !== "function" ||
			((advanced || !ADVANCED_TOOL_NAMES.has(tool.function.name)) &&
				(!worker || !PARENT_PRIVATE_CONTROLS.has(tool.function.name)) &&
				isToolAllowed(scope.settings, scope.profile, tool.function.name)),
	)
}

export function assertToolAllowed(scope: ToolPermissionScope | undefined, toolName: string): void {
	if (scope && PARENT_PRIVATE_CONTROLS.has(toolName) && privateWorker(scope))
		throw new Error(`Tool "${toolName}" belongs to the parent private session, not its delegated branch.`)
	if (scope && ADVANCED_TOOL_NAMES.has(toolName) && !advancedToolsEnabled(scope))
		throw new Error(`Tool "${toolName}" requires advanced tools to be enabled for this session.`)
	if (!scope || isToolAllowed(scope.settings, scope.profile, toolName)) return
	throw new Error(`Tool "${toolName}" is denied for ${profileLabel(scope.profile)}.`)
}

function profileLabel(profile: ToolPermissionProfileId): string {
	return TOOL_PERMISSION_PROFILES.find((option) => option.id === profile)?.label ?? profile
}
