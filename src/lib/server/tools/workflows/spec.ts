import { isDeepStrictEqual } from "node:util"
import { optionalFiniteNumberArg, requiredStringArg } from "../types"
import { MAGI_REVIEWERS } from "../../instructions/magi"

export type WorkflowBody =
	| { tool: string; args: Record<string, unknown> }
	| { prompt: string; agent?: string; system_prompt?: string; reasoning_effort?: string }
export interface WorkflowSpec {
	kind: "agent" | "foreach" | "repeat" | "magi"
	body: WorkflowBody
	items: unknown[]
	limit: number
	concurrency: number
	onError: "stop" | "continue"
	intervalMs: number
	until?: { path: string; equals: unknown }
}
export const workflowNames = new Set(["spawn_clara_agent", "consult_magi", "foreach", "repeat"])
export function isCoordinatorTool(name: string): boolean {
	return workflowNames.has(name) || ["propose_identity_edit", "tool_job_wait", "tool_job_cancel"].includes(name)
}
function record(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(field + " must be an object")
	return value as Record<string, unknown>
}
function integer(value: unknown, field: string, fallback?: number): number {
	const number = optionalFiniteNumberArg(value, field) ?? fallback
	if (number === undefined || !Number.isSafeInteger(number) || number < 1)
		throw new Error(field + " must be a positive integer")
	return number
}
export function parseWorkflow(name: string, args: Record<string, unknown>): WorkflowSpec {
	if (!workflowNames.has(name)) throw new Error("Unknown workflow tool")
	const kind = name === "spawn_clara_agent" || name === "consult_magi" ? "agent" : (name as "foreach" | "repeat")
	const raw = kind === "agent" ? args : record(args.body, "body")
	if (kind === "agent" && raw.tool !== undefined) throw new Error(name + " requires a prompt")
	let body: WorkflowBody
	if (raw.tool !== undefined && raw.prompt === undefined) {
		body = { tool: requiredStringArg(raw.tool, "body.tool"), args: record(raw.args ?? {}, "body.args") }
	} else if (raw.prompt !== undefined && raw.tool === undefined) {
		body = { prompt: requiredStringArg(raw.prompt, "prompt") }
		if (raw.reasoning_effort !== undefined)
			body.reasoning_effort = requiredStringArg(raw.reasoning_effort, "reasoning_effort")
		if (raw.agent !== undefined) body.agent = requiredStringArg(raw.agent, "agent")
		if (raw.system_prompt !== undefined) body.system_prompt = requiredStringArg(raw.system_prompt, "system_prompt")
	} else throw new Error("body must contain either tool or prompt")
	if (name === "consult_magi" && "prompt" in body)
		return {
			kind: "magi",
			body: {
				tool: "spawn_agent",
				args: { prompt: body.prompt, reasoning_effort: body.reasoning_effort, agent: { $loop: "item" } },
			},
			items: [...MAGI_REVIEWERS, "magi"],
			limit: MAGI_REVIEWERS.length + 1,
			concurrency: 1,
			onError: "continue",
			intervalMs: 0,
		}
	const items = kind === "foreach" ? args.items : [null]
	if (!Array.isArray(items)) throw new Error("items must be an array")
	const until = args.until === undefined ? undefined : record(args.until, "until")
	if (kind === "repeat" && until && args.count !== undefined) throw new Error("Use either count or until, not both")
	if (until && !Object.hasOwn(until, "equals")) throw new Error("until.equals is required")
	const limit =
		kind === "repeat"
			? integer(until ? args.max_iterations : args.count, until ? "max_iterations" : "count")
			: items.length
	const concurrency = kind === "foreach" ? integer(args.concurrency, "concurrency", 1) : 1
	if (concurrency > 64) throw new Error("concurrency must be at most 64")
	if (
		concurrency > 1 &&
		(JSON.stringify(body).includes('"$loop":"previous') || ("prompt" in body && body.prompt.includes("{{previous")))
	)
		throw new Error("previous requires sequential execution (concurrency: 1)")
	if (args.on_error !== undefined && args.on_error !== "stop" && args.on_error !== "continue")
		throw new Error("on_error must be stop or continue")
	const seconds = optionalFiniteNumberArg(args.interval_seconds, "interval_seconds") ?? 0
	if (seconds < 0 || !Number.isFinite(seconds * 1000))
		throw new Error("interval_seconds must be a finite nonnegative duration")
	return {
		kind,
		body,
		items,
		limit,
		concurrency,
		onError: args.on_error === "continue" ? "continue" : "stop",
		intervalMs: seconds * 1000,
		...(until ? { until: { path: requiredStringArg(until.path, "until.path"), equals: until.equals } } : {}),
	}
}
export function pathValue(value: unknown, path: string): unknown {
	for (const key of path.split(".")) {
		if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
			throw new Error("Missing loop value: " + path)
		value = (value as Record<string, unknown>)[key]
	}
	return value
}
export function substitute(value: unknown, context: Record<string, unknown>): unknown {
	if (Array.isArray(value)) return value.map((item) => substitute(item, context))
	if (value && typeof value === "object") {
		const object = value as Record<string, unknown>
		if (Object.keys(object).length === 1 && typeof object.$loop === "string")
			return structuredClone(pathValue(context, object.$loop))
		return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, substitute(item, context)]))
	}
	return value
}
export function renderPrompt(prompt: string, context: Record<string, unknown>): string {
	return prompt.replace(/\{\{(item(?:\.[\w.-]+)?|index|previous(?:\.[\w.-]+)?)\}\}/g, (_match, key: string) => {
		const value = pathValue(context, key)
		return typeof value === "string" ? value : JSON.stringify(value)
	})
}
export function conditionMet(spec: WorkflowSpec, result: unknown): boolean {
	return !!spec.until && isDeepStrictEqual(pathValue(result, spec.until.path), spec.until.equals)
}
