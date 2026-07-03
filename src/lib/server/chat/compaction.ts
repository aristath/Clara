import type OpenAI from "openai"
import { createLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { llmString } from "../llm/strings"
import { messageParamText } from "./messages"

export function estimateTokens(messages: OpenAI.Chat.ChatCompletionMessageParam[]): number {
	let chars = 0
	for (const message of messages) {
		if (typeof message.content === "string") {
			chars += message.content.length
		} else if (Array.isArray(message.content)) {
			for (const part of message.content) {
				if (typeof part === "object" && "text" in part) chars += (part as { text: string }).text.length
			}
		}
	}
	return Math.ceil(chars / 3.5)
}

export async function compactConversation(
	client: OpenAI,
	model: string,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	lastAssistantContent: string,
	signal?: AbortSignal,
): Promise<{ role: "user" | "assistant"; content: string }[]> {
	const allMessages = [...messages, { role: "assistant" as const, content: lastAssistantContent }]
	const turns = allMessages
		.map(compactableLine)
		.filter((line): line is string => Boolean(line))
		.join("\n\n")

	const result = await createLoopProtectedChatCompletion(
		client,
		{
			model,
			messages: [
				{
					role: "user",
					content: llmString("compaction.prompt", { turns }),
				},
			],
		},
		{ signal },
	)

	const summary = result.choices[0]?.message?.content ?? ""
	return [
		{ role: "user", content: llmString("compaction.continuation_user") },
		{ role: "assistant", content: llmString("compaction.continuation_assistant", { summary }) },
	]
}

function compactableLine(message: OpenAI.Chat.ChatCompletionMessageParam): string | null {
	// Tool results are their own wire messages; keep them in the summary so
	// compacted history retains what tools returned.
	if (message.role === "tool") {
		const result = messageParamText(message).trim()
		return result ? `${llmString("compaction.role.tool")}: ${result}` : null
	}
	if (message.role !== "user" && message.role !== "assistant") return null
	let text = messageParamText(message)
		.replace(/<think>[\s\S]*?<\/think>/g, "")
		.replace(/<think>[\s\S]*/g, "")
		.trim()
	// Record the tools an assistant turn invoked so the summary keeps that context
	// even when the turn had no prose of its own.
	if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
		const tools = message.tool_calls
			.map((call) => (call.type === "function" ? call.function.name : "tool"))
			.join(", ")
		const note = llmString("compaction.tool_calls", { tools })
		text = text ? `${text}\n${note}` : note
	}
	if (!text) return null
	const role = message.role === "user" ? llmString("compaction.role.user") : llmString("compaction.role.assistant")
	return `${role}: ${text}`
}
