import type OpenAI from "openai"

type ChatDelta = OpenAI.Chat.ChatCompletionChunk.Choice.Delta

export function reasoningDelta(delta: ChatDelta | undefined): string {
	if (!delta) return ""
	const raw = delta as { reasoning?: unknown; reasoning_content?: unknown; thinking?: unknown }
	return `${typeof raw.reasoning === "string" ? raw.reasoning : ""}${
		typeof raw.reasoning_content === "string" ? raw.reasoning_content : ""
	}${typeof raw.thinking === "string" ? raw.thinking : ""}`
}
