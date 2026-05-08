import type OpenAI from "openai"
import { messageParamText } from "./messages"

export const COMPACT_SENTINEL = "__COMPACT__:"
export const ERROR_SENTINEL = "__ERROR__:"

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

	const result = await client.chat.completions.create({
		model,
		messages: [{
			role: "user",
			content: `Summarize the following conversation comprehensively. Capture all topics, questions, answers, decisions, and context needed to continue naturally. Do not omit important details.\n\n---\n${turns}\n---`,
		}],
	}, { signal })

	const summary = result.choices[0]?.message?.content ?? ""
	return [
		{ role: "user", content: "[Previous conversation has been summarized to free up context.]" },
		{ role: "assistant", content: `Summary of our conversation so far:\n\n${summary}` },
	]
}

function compactableLine(message: OpenAI.Chat.ChatCompletionMessageParam): string | null {
	if (message.role !== "user" && message.role !== "assistant") return null
	const text = messageParamText(message).replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*/g, "").trim()
	if (!text) return null
	return `${message.role === "user" ? "User" : "Assistant"}: ${text}`
}
