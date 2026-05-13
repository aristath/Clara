import type OpenAI from "openai"
import type { RunMode } from "$lib/run-mode"
import type { MCPClientHandle } from "../integrations/mcp"
import { resolveAgent } from "../instructions/agents"
import type { Skill } from "../instructions/skills"
import { type AgentRunOpts, type TaskEnqueueOpts, type ToolContext } from "../tools/registry"
import { streamWithTools } from "../llm/tool-loop"
import { llmString } from "../llm/strings"
import type { TaskExecutionResolver } from "./execution-types"

export interface AgentToolContextOptions {
	client: OpenAI
	model: string
	mcpHandles: MCPClientHandle[]
	workspace: string
	runMode: RunMode
	resolver?: TaskExecutionResolver
	skills?: Skill[]
	signal: () => AbortSignal | undefined
}

export function createAgentToolContext(options: AgentToolContextOptions): ToolContext {
	const context: ToolContext = {
		agentRunner,
		taskEnqueuer,
		...(options.skills?.length ? { skills: options.skills } : {}),
	}

	async function agentRunner(prompt: string, opts?: AgentRunOpts): Promise<string> {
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
			workspace: options.workspace,
			runMode: options.runMode,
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

	async function taskEnqueuer(nameOrSlug: string, opts?: TaskEnqueueOpts): Promise<string> {
		if (!options.resolver) throw new Error(llmString("tool_errors.task_enqueue_unavailable"))
		const item = await options.resolver.enqueueTask(nameOrSlug, opts)
		return JSON.stringify({
			id: item.id,
			status: item.status,
			taskId: item.taskId,
			scheduleId: item.scheduleId,
			title: item.title,
			dedupeKey: item.dedupeKey,
		})
	}

	return context
}
