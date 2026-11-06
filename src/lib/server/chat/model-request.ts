import type OpenAI from "openai"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { responseCall } from "../llm/response-engine"

export interface ModelRequestInput {
	model: string
	newThought?: boolean
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	tools: OpenAI.Chat.ChatCompletionTool[]
	temperature?: number
	reasoningEffort?: string
	maxTokens?: number
	contextWindow?: number
}

/** Shared by actual chat requests and the current-context preview. */
export function buildModelRequest(input: ModelRequestInput): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
	const request = responseCall<OpenAI.Chat.ChatCompletionCreateParamsStreaming>("build-model-request", [
		{
			model: input.model,
			newThought: input.newThought,
			messages: input.messages,
			tools: input.tools,
			temperature: input.temperature,
			reasoningEffort: input.reasoningEffort,
			maxTokens: input.maxTokens,
			contextWindow: input.contextWindow,
		},
		join(CLARA_DIR, "model-templates"),
	])
	// Context source references live with the retained materialization owner.
	return { ...request, messages: input.messages, tools: input.tools.length ? input.tools : undefined }
}
