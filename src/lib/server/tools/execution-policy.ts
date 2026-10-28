import type OpenAI from "openai"
import policies from "../../../../data/tools/execution.json"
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
	const { _execution, ...args } = input
	if (_execution === undefined) return { args, options: {} }
	if (!_execution || typeof _execution !== "object" || Array.isArray(_execution))
		throw new Error("_execution must be an object")
	const value = _execution as Record<string, unknown>
	if (Object.hasOwn(value, "mode")) throw new Error("Execution modes were removed; tool calls wait for their result")
	if (Object.keys(value).some((key) => key !== "depends_on")) throw new Error("Unknown _execution option")
	if (
		value.depends_on !== undefined &&
		(!Array.isArray(value.depends_on) ||
			value.depends_on.length > 100 ||
			!value.depends_on.every((id: unknown) => typeof id === "string" && id.length > 0))
	)
		throw new Error("_execution.depends_on must be an array of job IDs")
	return { args, options: value }
}

export function executionResources(name: string, args: Record<string, unknown>, userId: string): string[] {
	const resource = toolExecutionPolicy(name).resource
	if (!resource) return []
	if (resource === "gpu") return ["host:gpu-b60"]
	if (resource === "asr") return ["host:asr-files"]
	if (resource === "browser") return ["host:firefox"]
	if (resource === "sentinel" || resource === "wallet") return [`server:${resource}`]
	if (resource === "mail") return [`${userId}:mail:${resourceValue(args.account)}`]
	return [`${userId}:${resource}`]
}
function resourceValue(value: unknown): string {
	return typeof value === "string" || typeof value === "number" ? String(value) : "default"
}

export function normalizedExecutionArguments(
	definition: OpenAI.Chat.ChatCompletionTool,
	args: Record<string, unknown>,
) {
	return normalizeToolArguments(args, definition.type === "function" ? definition.function.parameters : undefined)
}
