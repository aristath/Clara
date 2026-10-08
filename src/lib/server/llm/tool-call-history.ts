import type OpenAI from "openai"
import { formatToolCallTrace, formatToolResultTrace } from "@clara/shared"

export function parseToolCallArguments(text: string): Record<string, unknown> {
	const value: unknown = JSON.parse(text)
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Tool arguments must be a JSON object")
	return value as Record<string, unknown>
}

function validArguments(text: string): boolean {
	try {
		parseToolCallArguments(text)
		return true
	} catch {
		return false
	}
}

/**
 * A rejected native call is still part of the transcript, but its malformed
 * arguments cannot be parsed by provider chat templates. Replay the affected
 * round as text, including every result, without repairing or executing it.
 * Other native rounds retain their original call/result pairs.
 */
export function normalizeToolCallHistory(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
	const textualCalls = new Map<string, string>()
	return messages.map((message) => {
		if (
			message.role === "assistant" &&
			message.tool_calls?.some((call) => call.type === "function" && !validArguments(call.function.arguments))
		) {
			const { tool_calls: calls, ...assistant } = message
			let trace = "\n[Tool-call record with invalid arguments; replayed as text.]\n"
			for (const call of calls) {
				const name = call.type === "function" ? call.function.name : call.custom.name
				const args = call.type === "function" ? call.function.arguments : call.custom.input
				textualCalls.set(call.id, name)
				trace += formatToolCallTrace(name, args)
			}
			return {
				...assistant,
				content: Array.isArray(assistant.content)
					? [...assistant.content, { type: "text" as const, text: trace }]
					: (assistant.content ?? "") + trace,
			}
		}
		if (message.role === "tool" && textualCalls.has(message.tool_call_id)) {
			const name = textualCalls.get(message.tool_call_id)!
			textualCalls.delete(message.tool_call_id)
			const result =
				typeof message.content === "string"
					? message.content
					: message.content.map((part) => part.text).join("")
			return { role: "assistant" as const, content: formatToolResultTrace(name, result) }
		}
		return message
	})
}
