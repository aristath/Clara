import { reasoningOptions } from "../llm/model-routing"
import type { ModelClient } from "../llm/native-request"
import type { Settings } from "$lib/types/settings"
import type { MCPClientHandle } from "../integrations/mcp"
import type { Skill } from "../instructions/skills"
import { type ToolContext } from "../tools/registry"
import type { ToolPermissionScope } from "../tools/permissions"

export interface AgentToolContextOptions {
	client: ModelClient
	model: string
	mcpHandles: MCPClientHandle[]
	playbookId: string
	playbookRunId?: string
	playbookCwd: string
	reasoningSettings?: Pick<Settings, "reasoningLevels" | "defaultReasoningEffort">
	reasoningEffort?: string | null
	toolPermissionScope: ToolPermissionScope
	skills?: Skill[]
	signal?: AbortSignal
}

export function createAgentToolContext(options: AgentToolContextOptions): ToolContext {
	return {
		agentRuntime: {
			client: options.client,
			model: options.model,
			mcpHandles: options.mcpHandles,
			playbookCwd: options.playbookCwd,
			reasoningEffort: options.reasoningEffort,
			reasoningSettings: options.reasoningSettings && {
				reasoningLevels: options.reasoningSettings.reasoningLevels,
				defaultReasoningEffort: options.reasoningSettings.defaultReasoningEffort,
			},
		},
		signal: options.signal,
		profile: options.toolPermissionScope.profile,
		sessionId: options.toolPermissionScope.sessionId,
		reasoningLevels: reasoningOptions(options.reasoningSettings ?? {}).levels,
		playbookId: options.playbookId,
		playbookRunId: options.playbookRunId,
		...(options.skills?.length ? { skills: options.skills } : {}),
	}
}
