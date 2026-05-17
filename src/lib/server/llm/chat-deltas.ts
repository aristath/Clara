import type OpenAI from "openai"

type ChatDelta = OpenAI.Chat.ChatCompletionChunk.Choice.Delta

export function reasoningDelta(delta: ChatDelta | undefined): string {
	if (!delta) return ""
	const raw = delta as { reasoning_content?: unknown; thinking?: unknown }
	return `${typeof raw.reasoning_content === "string" ? raw.reasoning_content : ""}${typeof raw.thinking === "string" ? raw.thinking : ""}`
}
