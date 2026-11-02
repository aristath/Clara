import type OpenAI from "openai"
import { responseCall } from "./response-engine.ts"
type ChatDelta = OpenAI.Chat.ChatCompletionChunk.Choice.Delta
export function reasoningDelta(delta: ChatDelta | undefined): string {
	const raw = delta as { reasoning?: unknown; reasoning_content?: unknown; thinking?: unknown } | undefined
	return responseCall("reasoning-delta", [
		{ reasoning: raw?.reasoning, reasoning_content: raw?.reasoning_content, thinking: raw?.thinking },
	])
}
