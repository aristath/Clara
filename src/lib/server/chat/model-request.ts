import type OpenAI from "openai"
import { contextCall } from "./context-engine.ts"
import { withModelTemplates } from "./model-templates"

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
	return withModelTemplates({
		model: input.model,
		messages: input.messages,
		...(input.newThought ? { continue_final_message: false, add_generation_prompt: true } : {}),
		tools: input.tools.length > 0 ? input.tools : undefined,
		parallel_tool_calls: false,
		stream: true as const,
		stream_options: { include_usage: true },
		temperature: input.temperature,
		// "off" controls the template, rather than becoming a model effort label.
		...(input.reasoningEffort === "off"
			? { chat_template_kwargs: { enable_thinking: false } }
			: input.reasoningEffort
				? {
						reasoning_effort:
							input.reasoningEffort as OpenAI.Chat.ChatCompletionCreateParamsStreaming["reasoning_effort"],
					}
				: {}),
		...(input.newThought ? { chat_template_kwargs: { enable_thinking: true, preserve_thinking: true } } : {}),
		max_tokens: completionTokenBudget(input),
	})
}

export function completionTokenBudget(
	input: Pick<ModelRequestInput, "maxTokens" | "contextWindow" | "messages" | "tools">,
): number {
	return contextCall("completion-budget", [
		{
			messages: input.messages,
			tools: input.tools,
			contextWindow: input.contextWindow,
			maxTokens: input.maxTokens,
		},
	])
}

/** Validate the actual normalized body, including observations or system-role fallback. */
export function budgetModelRequest(
	request: Pick<OpenAI.Chat.ChatCompletionCreateParamsStreaming, "messages" | "tools" | "max_tokens">,
	input: Pick<ModelRequestInput, "contextWindow" | "maxTokens">,
): void {
	request.max_tokens = contextCall("budget-model-request", [
		{ messages: request.messages, tools: request.tools },
		{ contextWindow: input.contextWindow, maxTokens: input.maxTokens },
	])
}
