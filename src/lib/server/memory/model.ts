import type { Settings } from "@clara/shared"
import { buildModelRequest } from "../chat/model-request"
import { createLLMClient } from "../integrations/llm"
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"

/** Small, isolated requests shared by both memory stages. */
export async function memoryCompletion(settings: Settings, prompt: string, content: string, signal?: AbortSignal) {
	const bounded = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(10 * 60 * 1000)])
	const request = buildModelRequest({
		model: settings.defaultModel,
		reasoningEffort: "xhigh",
		temperature: 0,
		tools: [],
		messages: [
			{ role: "system", content: prompt },
			{ role: "user", content },
		],
	})
	let text = ""
	for await (const chunk of streamLoopProtectedChatCompletion(
		createLLMClient(settings.llmBaseUrl, settings.llmApiKey),
		request,
		{ signal: bounded, maxRetries: 0 },
	)) {
		text += chunk.choices[0]?.delta.content ?? ""
		if (chunk.choices.some((choice) => choice.finish_reason === "length"))
			throw new Error("The model reached its output limit; no memory change was accepted")
	}
	return text
}
