import { executeDomainTool } from "../core/domain-tools.ts"
import type OpenAI from "openai"
import { llmString } from "../llm/strings"
import { isolatedAgent } from "./isolated-agent"
import { toolContextData, toolRegistry } from "./native-registry.ts"
import { optionalStringArg, requiredStringArg, type ToolContext, type ToolResult } from "./types"

export function getContextualToolDefinitions(ctx?: ToolContext): OpenAI.Chat.ChatCompletionTool[] {
	return toolRegistry("definitions", { context: toolContextData(ctx), contextualOnly: true, localize: false })
}

export async function callContextualTool(
	name: string,
	args: Record<string, unknown>,
	ctx?: ToolContext,
): Promise<string | ToolResult | null> {
	if (name === "read_identity") return executeDomainTool<ToolResult>(name, args, ctx)

	if (name === "spawn_agent") return isolatedAgent(args, ctx?.signal)
	if (name === "consult_magi") {
		const { runMagiJob } = await import("./workflows/runtime")
		return runMagiJob(requiredStringArg(args.prompt, "prompt"), {
			signal: ctx?.signal,
			profile: ctx?.profile,
			parentSessionId: ctx?.sessionId,
			parentJobId: ctx?.parentJobId,
			parentIteration: ctx?.parentIteration,
			reasoningEffort: optionalStringArg(args.reasoning_effort, "reasoning_effort"),
		})
	}
	if (name === "spawn_clara_agent") {
		if (!ctx?.agentRunner) return { ok: false, text: llmString("tool_results.contextual.agent_unavailable") }
		const prompt = requiredStringArg(args.prompt, "prompt")
		const agent = optionalStringArg(args.agent, "agent")
		const systemPrompt = optionalStringArg(args.system_prompt, "system_prompt")
		const reasoningEffort = optionalStringArg(args.reasoning_effort, "reasoning_effort")
		return ctx.agentRunner(prompt, {
			agent,
			systemPrompt,
			...(reasoningEffort ? { reasoningEffort } : {}),
			...(ctx.signal ? { signal: ctx.signal } : {}),
		})
	}

	if (name === "load_skill") return executeDomainTool<string | ToolResult>(name, args, ctx)

	if (name === "propose_identity_edit") {
		const prepared = await executeDomainTool<{ result: ToolResult } | { review: unknown; prompt: string }>(
			name,
			args,
			ctx,
		)
		if ("result" in prepared) return prepared.result
		// The established execution host retains this live callback and its signal.
		const verdict = await ctx!.agentRunner!(prepared.prompt, {
			agent: "magi",
			...(ctx?.signal ? { signal: ctx.signal } : {}),
		})
		ctx?.signal?.throwIfAborted()
		return executeDomainTool<string | ToolResult>("finish_identity_edit", { review: prepared.review, verdict }, ctx)
	}

	return null
}
