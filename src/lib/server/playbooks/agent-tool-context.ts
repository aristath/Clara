import { reasoningOptions, resolveReasoningEffort } from "../llm/model-routing"
import type { ModelClient } from "../llm/native-request"
import type { Settings } from "$lib/types/settings"
import type { MCPClientHandle } from "../integrations/mcp"
import { resolveAgent } from "../instructions/agents"
import type { Skill } from "../instructions/skills"
import { type AgentRunOpts, type ToolContext } from "../tools/registry"
import type { ToolPermissionScope } from "../tools/permissions"
import { streamWithTools } from "../llm/tool-loop"
import { llmString } from "../llm/strings"

export interface AgentToolContextOptions {
	client: ModelClient
	model: string
	mcpHandles: MCPClientHandle[]
	workspace: string
	playbookId: string
	playbookRunId?: string
	playbookCwd: string
	playbookCwdResolver: (playbookId: string) => string
	reasoningSettings?: Pick<Settings, "reasoningLevels" | "defaultReasoningEffort">
	reasoningEffort?: string | null
	toolPermissionScope: ToolPermissionScope
	skills?: Skill[]
	signal: () => AbortSignal | undefined
}

export function createAgentToolContext(options: AgentToolContextOptions): ToolContext {
	const context: ToolContext = {
		profile: options.toolPermissionScope.profile,
		sessionId: options.toolPermissionScope.sessionId,
		reasoningLevels: reasoningOptions(options.reasoningSettings ?? {}).levels,
		playbookId: options.playbookId,
		playbookRunId: options.playbookRunId,
		agentRunner,
		...(options.skills?.length ? { skills: options.skills } : {}),
	}

	async function agentRunner(prompt: string, opts?: AgentRunOpts): Promise<string> {
		if (opts?.agent === "magi") {
			const { runMagiJob } = await import("../tools/workflows/runtime")
			return runMagiJob(prompt, {
				...opts,
				signal: opts.signal ?? options.signal(),
				profile: options.toolPermissionScope.profile,
				parentSessionId: options.toolPermissionScope.sessionId,
				workspace: options.workspace,
				reasoningEffort: opts.reasoningEffort ?? options.reasoningEffort ?? undefined,
			})
		}
		let systemPrompt = opts?.systemPrompt
		let temperature: number | undefined
		if (opts?.agent) {
			const resolved = await resolveAgent(opts.agent)
			if (!resolved) throw new Error(llmString("tool_errors.agent.not_found", { agent: opts.agent }))
			systemPrompt = resolved.systemPrompt
			temperature = resolved.temperature
		}
		let result = ""
		const toolsSeen: string[] = []
		for await (const chunk of streamWithTools(options.client, options.model, prompt, options.mcpHandles, {
			systemPrompt,
			temperature,
			signal: options.signal(),
			toolCtx: context,
			toolPermissionScope: options.toolPermissionScope,
			workspace: options.workspace,
			playbookId: options.playbookId,
			playbookCwd: options.playbookCwd,
			playbookCwdResolver: options.playbookCwdResolver,
			reasoningEffort:
				opts?.reasoningEffort !== undefined
					? resolveReasoningEffort(options.reasoningSettings ?? {}, opts.reasoningEffort)
					: options.reasoningEffort,
		})) {
			if (chunk.kind === "tool-call") toolsSeen.push(chunk.name)
			else if (chunk.kind === "done") result = chunk.result
		}
		if (toolsSeen.length > 0) {
			const summary = [...new Set(toolsSeen)].join(", ")
			return llmString("tool_results.subagent.summary", {
				count: toolsSeen.length,
				tools: summary,
				result,
			})
		}
		return result
	}

	return context
}
