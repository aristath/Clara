import type OpenAI from "openai"
import policies from "../../../../data/tools/execution.json"
import { normalizeToolArguments } from "./argument-normalization"

export type ExecutionMode = "async" | "wait"
export interface ExecutionOptions {
	mode?: ExecutionMode
	depends_on?: string[]
}
interface Policy {
	mode: ExecutionMode | "conditional"
	resource?: string
	waitOnly?: boolean
}

export function toolExecutionPolicy(name: string): Policy {
	return (policies as Record<string, Policy>)[name] ?? { mode: "wait" }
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
	if (Object.keys(value).some((key) => key !== "mode" && key !== "depends_on"))
		throw new Error("Unknown _execution option")
	if (value.mode !== undefined && value.mode !== "wait" && value.mode !== "async")
		throw new Error("_execution.mode must be async or wait")
	if (
		value.depends_on !== undefined &&
		(!Array.isArray(value.depends_on) ||
			value.depends_on.length > 100 ||
			!value.depends_on.every((id: unknown) => typeof id === "string" && id.length > 0))
	)
		throw new Error("_execution.depends_on must be an array of job IDs")
	return { args, options: value }
}

/** Explicit argument-sensitive contracts; unknown tools default to wait. */
export function resolveExecutionMode(
	name: string,
	args: Record<string, unknown>,
	options: ExecutionOptions,
): ExecutionMode {
	const policy = toolExecutionPolicy(name)
	if (policy.waitOnly && options.mode === "async") throw new Error(`${name} requires wait execution`)
	if (options.mode) return options.mode
	if (policy.mode !== "conditional") return policy.mode
	switch (name) {
		case "himalaya_message_compose":
		case "himalaya_message_reply":
		case "himalaya_message_reply_all":
		case "himalaya_message_forward":
			return args.send === true || (typeof args.save === "string" && args.save.length > 0) ? "async" : "wait"
		case "mcp__firefox__screenshot_page":
		case "mcp__firefox__screenshot_by_uid":
			return args.saveTo ? "async" : "wait"
		default:
			// Shell, raw protocol, JS and delegated reasoning need an explicit
			// async choice when their successful output is not required.
			return "wait"
	}
}

export function executionResources(name: string, args: Record<string, unknown>, userId: string): string[] {
	const resource = toolExecutionPolicy(name).resource
	if (!resource) return []
	if (resource === "gpu") return ["host:gpu-b60"]
	if (resource === "browser") return ["host:firefox"]
	if (resource === "sentinel" || resource === "wallet") return [`server:${resource}`]
	if (resource === "mail") return [`${userId}:mail:${resourceValue(args.account)}`]
	if (resource === "phone") return [`${userId}:phone:${resourceValue(args.device_id)}`]
	return [`${userId}:${resource}`]
}
function resourceValue(value: unknown): string {
	return typeof value === "string" || typeof value === "number" ? String(value) : "default"
}

export function executionDefinition(definition: OpenAI.Chat.ChatCompletionTool): OpenAI.Chat.ChatCompletionTool {
	if (definition.type !== "function") return definition
	const fn = definition.function
	if (fn.name === "conversation_memory_read" || fn.name === "conversation_memory_write") return definition
	const parameters = fn.parameters ?? { type: "object" }
	const properties = (parameters.properties ?? {}) as Record<string, unknown>
	if (properties._execution) throw new Error(`Reserved execution argument in ${fn.name}`)
	const policy = toolExecutionPolicy(fn.name)
	return {
		...definition,
		function: {
			...fn,
			description: `${fn.description ?? ""}\n${policy.waitOnly ? "Execution: wait only. The call waits for completion and returns its result; async is not supported." : `Execution default: ${policy.mode}. Use _execution.mode=wait when the successful result or completion is needed for a dependent step. Async returns an accepted job_id immediately, not a completed action; results remain available through tool_job_status/tool_job_wait.`} Use _execution.depends_on for prerequisite job IDs.`,
			parameters: {
				...parameters,
				properties: {
					...properties,
					_execution: {
						type: "object",
						additionalProperties: false,
						properties: {
							mode: { type: "string", enum: policy.waitOnly ? ["wait"] : ["async", "wait"] },
							depends_on: { type: "array", items: { type: "string" }, maxItems: 100 },
						},
					},
				},
			},
		},
	}
}

export function normalizedExecutionArguments(
	definition: OpenAI.Chat.ChatCompletionTool,
	args: Record<string, unknown>,
) {
	return normalizeToolArguments(args, definition.type === "function" ? definition.function.parameters : undefined)
}
