import { errorMessage, type ModelCapabilities } from "../../../../apps/clara-ui/src/browser/index.js"
import { responseMetadata, responseCall } from "../llm/response-engine"
import type { ModelClient } from "../llm/native-request"
export { createChatCompletion, streamChatCompletion } from "../llm/native-request"
export type { ModelClient } from "../llm/native-request"
export type InferencePriority = ModelClient["priority"]
export interface LLMHealth {
	ok: boolean
	models?: string[]
	modelContexts?: Record<string, number>
	modelCapabilities?: Record<string, ModelCapabilities>
	error?: string
}
export function createLLMClient(
	baseUrl?: string,
	apiKey?: string,
	priority: InferencePriority = "normal",
): ModelClient {
	return responseCall("model-connection", [baseUrl, apiKey, priority])
}
export async function checkLLMHealth(baseUrl?: string, apiKey?: string, timeoutMs = 2000): Promise<LLMHealth> {
	try {
		return await responseMetadata("metadata-health", { client: createLLMClient(baseUrl, apiKey), timeoutMs })
	} catch (error) {
		return { ok: false, error: errorMessage(error) }
	}
}
export async function fetchModelContextWindow(
	baseUrl: string | undefined,
	apiKey: string | undefined,
	model: string,
	signal: AbortSignal,
	timeoutMs = 2000,
): Promise<number | undefined> {
	try {
		const result = await responseMetadata<number | null>(
			"metadata-context",
			{ client: createLLMClient(baseUrl, apiKey), model, timeoutMs },
			signal,
		)
		return result ?? undefined
	} catch (error) {
		console.warn("Model context discovery unavailable:", errorMessage(error))
		return undefined
	}
}
export function fetchRouterJSON(
	baseUrl: string | undefined,
	apiKey: string | undefined,
	path: string,
	body?: object,
	timeoutMs = 120000,
	signal?: AbortSignal,
): Promise<{ ok: boolean; status: number; body: unknown }> {
	return responseMetadata(
		"metadata-router-request",
		{ client: createLLMClient(baseUrl, apiKey), path, body, timeoutMs },
		signal,
	)
}
