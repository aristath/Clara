import type OpenAI from "openai"
import { domainQuery } from "../core/domain-client.ts"
import { restoreUndefined } from "../core/go-values.ts"
import type { ToolContext } from "./types.ts"

/** Live callbacks remain in the execution host; only their availability crosses. */
export function toolContextData(ctx?: ToolContext) {
	return {
		profile: ctx?.profile,
		reasoningLevels: ctx?.reasoningLevels,
		skills: ctx?.skills,
		agentRunner: !!ctx?.agentRunner,
	}
}

export function toolRegistry<T>(op: string, fields: Record<string, unknown> = {}): T {
	const reply = domainQuery<T>({ domain: "tool-registry", op, ...fields })
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), { storage: reply.storage, errno: reply.errno })
	return reply.result
}

export function builtinToolDefinition(name: string): OpenAI.Chat.ChatCompletionTool {
	const definition = toolRegistry<OpenAI.Chat.ChatCompletionTool | null>("definition", { name })
	if (!definition) throw new Error(`Unknown builtin tool: ${name}`)
	return definition
}

export function prepareBuiltinArguments(name: string, args: Record<string, unknown>, ctx?: ToolContext) {
	const prepared = toolRegistry<Record<string, unknown>>("prepare", { name, args, context: toolContextData(ctx) })
	return restoreUndefined(args, prepared) as Record<string, unknown>
}
