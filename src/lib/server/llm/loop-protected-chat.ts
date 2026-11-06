import type OpenAI from "openai"
import { nativeRequest, type ModelClient, type NativeRequestOptions, type CompletionInput } from "./native-request"
import { responseCall } from "./response-engine"
import type { LoopGuardConfig } from "./repetition-guard"

export interface LoopProtectedChatOptions extends NativeRequestOptions {
	loopGuard?: Partial<LoopGuardConfig> | false
	action?: "heal" | "log"
	rateLimit?: { maxRetries?: number }
}

export async function* streamLoopProtectedChatCompletion(
	client: ModelClient,
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
	options: LoopProtectedChatOptions = {},
): AsyncGenerator<OpenAI.Chat.ChatCompletionChunk> {
	yield* nativeRequest(client, params, options, true)
}

export async function createLoopProtectedChatCompletion(
	client: ModelClient,
	params: CompletionInput,
	options: LoopProtectedChatOptions = {},
): Promise<OpenAI.Chat.ChatCompletion> {
	const request = nativeRequest(client, params, options, "completion")
	const result = await request.next()
	if (!result.done || !result.value) {
		await request.return(undefined)
		throw new Error("Model returned no completion")
	}
	return result.value
}

export function normalizeChatRequest(
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
	return responseCall("normalize-request", [params])
}
