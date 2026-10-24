import { normalizeContent, contentText, toolResultStatus, type ToolCallPart } from "@clara/shared"
import type { IncomingChatMessage } from "./messages"
import { isContinuation } from "./continuation.ts"

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical)
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([key, value]) => [key, canonical(value)]),
		)
	return value
}

function operation(call: ToolCallPart): string | undefined {
	let args: Record<string, unknown>
	try {
		const value: unknown = typeof call.args === "string" ? JSON.parse(call.args) : call.args
		if (!value || typeof value !== "object" || Array.isArray(value)) return
		args = value as Record<string, unknown>
	} catch {
		return
	}
	if (!args || !Object.keys(args).length) return
	if (call.name === "memory_query") {
		if (typeof args.query === "string") args = { ...args, query: { text: args.query } }
	}
	return `${call.name}:${JSON.stringify(canonical(args))}`
}

function preExecutionRejection(call: ToolCallPart, text: string): boolean {
	if (
		text === `Error: Unknown or unavailable tool ${call.name}` ||
		text.startsWith(`Error: Tool "${call.name}" is denied for `)
	)
		return true
	// These are known decoder/argument checks in the local memory handlers, before mutation.
	if (
		["memory_query", "memory_record", "memory_graph", "memory_vocabulary"].includes(call.name) &&
		text.startsWith("Error: input JSON:")
	)
		return true
	return (
		(call.name === "memory_query" && text === "Error: query must be an object") ||
		(call.name === "memory_record" && text === "Error: action must be a string")
	)
}

/** Only proven pre-execution rejections can disappear after a matching successful repair. */
export function resolvedFailures(messages: IncomingChatMessage[]): Set<string> {
	const resolved = new Set<string>()
	let rejected = new Map<string, string[]>()
	for (const message of messages) {
		if (message.role === "user" && !isContinuation(contentText(normalizeContent(message.content))))
			rejected = new Map()
		const parts = normalizeContent(message.content).parts
		for (const result of parts) {
			if (result.type !== "tool_result") continue
			const call = parts.find((part): part is ToolCallPart => part.type === "tool_call" && part.id === result.id)
			const key = call && operation(call)
			if (!key) continue
			const status = toolResultStatus(result)
			if (status === "failed" && call && preExecutionRejection(call, result.result))
				rejected.set(key, [...(rejected.get(key) ?? []), result.id])
			else if (status === "completed") for (const id of rejected.get(key) ?? []) resolved.add(id)
		}
	}
	return resolved
}
