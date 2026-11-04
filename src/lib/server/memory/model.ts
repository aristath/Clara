import type { Settings } from "@clara/shared"
import type OpenAI from "openai"
import { buildModelRequest } from "../chat/model-request"
import { createLLMClient, createChatCompletion } from "../integrations/llm"

/** Small, isolated requests shared by both memory stages. */
export async function memoryCompletion(
	settings: Settings,
	prompt: string,
	content: string,
	signal?: AbortSignal,
	contextWindow?: number,
	responseFormat?: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming["response_format"],
) {
	const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10 * 60 * 1000)])
	const request = {
		...buildModelRequest({
			model: settings.defaultModel,
			reasoningEffort: "xhigh",
			contextWindow,
			tools: [],
			messages: [
				{ role: "system", content: prompt },
				{ role: "user", content },
			],
		}),
		stream: false as const,
		stream_options: undefined,
		response_format: responseFormat,
	}
	// A memory response is an atomic document. Proxy streaming recovery can join
	// partial attempts into one invalid document; let the worker retry whole jobs.
	const reply = await createChatCompletion(
		createLLMClient(settings.llmBaseUrl, settings.llmApiKey, "normal"),
		request,
		{
			signal: bounded,
			maxRetries: 0,
		},
	)
	const choice = reply.choices[0]
	if (choice?.finish_reason === "length")
		throw new Error("The model reached its output limit; no memory change was accepted")
	if (choice?.finish_reason !== "stop" || !choice.message.content?.trim())
		throw new Error("The model finished without a complete memory revision; the incoming account remains pending")
	return choice.message.content
}
