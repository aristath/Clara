import type OpenAI from "openai"
import { isRuntimeObservation } from "@clara/shared"
import { messageReference } from "./message-projection"
import { isRecollection } from "./related-memories"
import { contextSafetyMargin, estimateRequestSafetyTokens } from "./context-budget"

export interface ModelRequestInput {
	model: string
	continueMessageId?: number
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	tools: OpenAI.Chat.ChatCompletionTool[]
	temperature?: number
	reasoningEffort?: string
	maxTokens?: number
	contextWindow?: number
}

/** Shared by actual chat requests and the current-context preview. */
export function buildModelRequest(input: ModelRequestInput): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
	return {
		model: input.model,
		messages: input.continueMessageId
			? continuationMessages(input.messages, input.continueMessageId)
			: input.messages,
		...(input.continueMessageId ? { continue_final_message: true, add_generation_prompt: false, echo: false } : {}),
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
		max_tokens: completionTokenBudget(input),
	}
}

function normalizeMaxTokens(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 64_000
	return Math.max(1, Math.floor(value))
}

export function completionTokenBudget(
	input: Pick<ModelRequestInput, "maxTokens" | "contextWindow" | "messages" | "tools">,
): number {
	const desired = normalizeMaxTokens(input.maxTokens)
	const contextWindow = input.contextWindow
	if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return desired
	const promptTokens = estimateRequestSafetyTokens(input.messages, input.tools)
	const safetyMargin = contextSafetyMargin(contextWindow)
	return Math.max(1, Math.min(desired, Math.floor(contextWindow) - promptTokens - safetyMargin))
}

/** Keep runtime observations available while leaving the actual assistant text open at the end. */
export function continuationMessages(messages: OpenAI.Chat.ChatCompletionMessageParam[], messageId: number) {
	const textMessages = messages.filter(
		(message) =>
			message.role === "assistant" &&
			messageReference(message)?.messageId === messageId &&
			typeof message.content === "string" &&
			message.content.length > 0 &&
			!message.tool_calls?.length,
	)
	const last = textMessages.at(-1)
	if (!last) throw new Error("The response to continue is no longer available in context")
	const trailing = messages.slice(messages.indexOf(last) + 1)
	if (trailing.some((message) => !isRuntimeObservation(message) && !isRecollection(message)))
		throw new Error("Cannot continue a response after another conversation message")
	// Async receipts can split one response into several text projections mid-sentence.
	// Reassemble its text without replaying any of its historical actions.
	const selected = new Set(textMessages)
	return [
		...messages.filter((message) => !selected.has(message)),
		{ ...last, content: textMessages.map((message) => message.content as string).join("") },
	]
}
