import { extractDelta } from "./delta"
import { ToolCallAccumulator, type ToolCall, type ToolCallDelta } from "./tool-call-accumulator"

/**
 * Consumes a streamed chat completion and produces a NormalizedTurn — the single
 * representation both the chat and autonomy loops work in. Content and reasoning
 * are yielded as they arrive (so callers can stream to a UI), tool-call deltas
 * are merged via the shared accumulator, and the final turn is the generator's
 * return value. All transport/dialect specifics stop here.
 */
export interface NormalizedTurn {
	reasoning: string
	content: string
	toolCalls: ToolCall[]
	finishReason: string | null
}

export type DecodeEvent = { kind: "content"; text: string } | { kind: "reasoning"; text: string }

export interface StreamChunk {
	choices?: {
		delta?: {
			content?: string | null
			reasoning_content?: string | null
			thinking?: string | null
			reasoning?: string | null
			tool_calls?: ToolCallDelta[]
		} | null
		finish_reason?: string | null
	}[]
}

export async function* decodeStream(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<DecodeEvent, NormalizedTurn> {
	const tools = new ToolCallAccumulator()
	let content = ""
	let reasoning = ""
	let finishReason: string | null = null

	for await (const chunk of chunks) {
		const choice = chunk.choices?.[0]
		if (!choice) continue
		const parts = extractDelta(choice.delta)
		if (parts.reasoning) {
			reasoning += parts.reasoning
			yield { kind: "reasoning", text: parts.reasoning }
		}
		if (parts.content) {
			content += parts.content
			yield { kind: "content", text: parts.content }
		}
		for (const delta of choice.delta?.tool_calls ?? []) tools.add(delta)
		if (choice.finish_reason) finishReason = choice.finish_reason
	}

	return { reasoning, content, toolCalls: tools.result(), finishReason }
}
