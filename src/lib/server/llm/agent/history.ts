import type OpenAI from "openai"
import type { ToolCall } from "./tool-call-accumulator"

/**
 * Canonical builders for the assistant/tool messages that thread a tool round
 * back into the conversation. Because the input `ToolCall`s already carry a
 * valid id, name, and arguments (see ToolCallAccumulator), the assistant
 * `tool_calls[].id` and the tool message `tool_call_id` are guaranteed to pair —
 * no non-null assertions, no undefined ids reaching the backend.
 */
export function buildAssistantMessage(
	content: string,
	toolCalls: ToolCall[],
): OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam {
	const message: OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam = {
		role: "assistant",
		content: content || null,
	}
	if (toolCalls.length > 0) {
		message.tool_calls = toolCalls.map((call) => ({
			id: call.id,
			type: "function",
			function: { name: call.name, arguments: call.arguments },
		}))
	}
	return message
}

export function buildToolMessage(
	call: ToolCall,
	result: string,
): OpenAI.Chat.Completions.ChatCompletionToolMessageParam {
	return { role: "tool", tool_call_id: call.id, content: result }
}
