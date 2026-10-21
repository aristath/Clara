import type OpenAI from "openai"
import { runtimeData } from "@clara/shared"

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
/** Preserve rejected native rounds as separate observations for providers unable to parse their arguments. */
export function normalizeToolCallHistory(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
	const textualCalls = new Map<string, string>()
	return messages.flatMap((message): OpenAI.Chat.ChatCompletionMessageParam[] => {
		if (
			message.role === "assistant" &&
			message.tool_calls?.some((call) => call.type === "function" && !validArguments(call.function.arguments))
		) {
			const { tool_calls: calls, ...assistant } = message
			const observations: OpenAI.Chat.ChatCompletionMessageParam[] = []
			if (assistant.content) observations.push(assistant)
			for (const call of calls) {
				const name = call.type === "function" ? call.function.name : call.custom.name
				const args = call.type === "function" ? call.function.arguments : call.custom.input
				textualCalls.set(call.id, name)
				observations.push({
					role: "system",
					name: "clara_runtime",
					content: runtimeData({
						kind: "tool_call",
						name,
						call_id: call.id,
						arguments: args,
						invalid_arguments: true,
					}),
				})
			}
			return observations
		}
		if (message.role === "tool" && textualCalls.has(message.tool_call_id)) {
			const name = textualCalls.get(message.tool_call_id)!
			textualCalls.delete(message.tool_call_id)
			const result =
				typeof message.content === "string"
					? message.content
					: message.content.map((part) => part.text).join("")
			return [
				{
					role: "system",
					name: "clara_runtime",
					content: runtimeData({ kind: "tool_result", name, call_id: message.tool_call_id, result }),
				},
			]
		}
		return [message]
	})
}
