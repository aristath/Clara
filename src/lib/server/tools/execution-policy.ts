import type OpenAI from "openai"
import policies from "../../../../data/tools/execution.json"
import { workflowCall } from "./workflows/engine.ts"
import { normalizeToolArguments } from "./argument-normalization"

export interface ExecutionOptions {
	depends_on?: string[]
}
interface Policy {
	resource?: string
}

export function toolExecutionPolicy(name: string): Policy {
	return (policies as Record<string, Policy>)[name] ?? {}
}

export function splitExecutionArguments(input: Record<string, unknown>): {
	args: Record<string, unknown>
	options: ExecutionOptions
} {
	return workflowCall("split-execution", { args: input })
}

export function executionResources(name: string, userId: string): string[] {
	return workflowCall("resources", { policy: toolExecutionPolicy(name), userId })
}

export function normalizedExecutionArguments(
	definition: OpenAI.Chat.ChatCompletionTool,
	args: Record<string, unknown>,
) {
	return normalizeToolArguments(args, definition.type === "function" ? definition.function.parameters : undefined)
}
