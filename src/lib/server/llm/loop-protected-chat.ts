import type OpenAI from "openai"
import { nativeRequest, type ModelClient, type NativeRequestOptions } from "./native-request"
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
	params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
	options: LoopProtectedChatOptions = {},
): Promise<OpenAI.Chat.ChatCompletion> {
	let content = ""
	for await (const chunk of streamLoopProtectedChatCompletion(
		client,
		{
			...params,
			stream: true,
		},
		{
			...options,
			onLoopDetected: async (event) => {
				content = ""
				await options.onLoopDetected?.(event)
			},
		},
	)) {
		for (const choice of chunk.choices) {
			const delta = choice.delta
			if (delta?.content) content += delta.content
		}
	}
	return {
		id: "loop-protected",
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: params.model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content,
					refusal: null,
				},
				finish_reason: "stop",
				logprobs: null,
			},
		],
	}
}

export function normalizeChatRequest(
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
	return responseCall("normalize-request", [params])
}
