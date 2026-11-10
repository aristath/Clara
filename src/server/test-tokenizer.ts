import { contextCall } from "../lib/server/chat/context-engine"

// Controlled tokenizer for existing transport/lifecycle fixtures. Production
// counts through the selected model; tokenizer-specific tests supply their own
// measured responses and failures. Reuse the native predecessor calculation so
// existing context-size assertions retain their original fixture meaning.
export function testTokenCount(input: unknown, contextWindow = 200000) {
	const request = input as { messages?: unknown[]; tools?: unknown[] }
	return {
		tokens: contextCall<number>("estimate", [request.messages ?? [], request.tools ?? [], "safety"]),
		contextWindow,
	}
}
