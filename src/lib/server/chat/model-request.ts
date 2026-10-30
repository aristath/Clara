import type OpenAI from "openai"
import { contextSafetyMargin, estimateRequestSafetyTokens } from "./context-budget"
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

function normalizeMaxTokens(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 64_000
	return Math.max(1, Math.floor(value))
}

export function completionTokenBudget(
	input: Pick<ModelRequestInput, "maxTokens" | "contextWindow" | "messages" | "tools">,
): number {
	return Math.max(1, Math.min(normalizeMaxTokens(input.maxTokens), availableCompletionTokens(input)))
}

function availableCompletionTokens(input: Pick<ModelRequestInput, "contextWindow" | "messages" | "tools">): number {
	const window = input.contextWindow
	if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return Infinity
	return Math.floor(window) - contextSafetyMargin(window) - estimateRequestSafetyTokens(input.messages, input.tools)
}

/** Validate the actual normalized body, including observations or system-role fallback. */
export function budgetModelRequest(
	request: Pick<OpenAI.Chat.ChatCompletionCreateParamsStreaming, "messages" | "tools" | "max_tokens">,
	input: Pick<ModelRequestInput, "contextWindow" | "maxTokens">,
): void {
	const available = availableCompletionTokens({ ...input, messages: request.messages, tools: request.tools ?? [] })
	if (available < 1) throw new Error("Model context budget exceeded: the request leaves no room for a response")
	request.max_tokens = Math.min(normalizeMaxTokens(input.maxTokens), available)
}
