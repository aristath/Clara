import type OpenAI from "openai"
import { errorMessage } from "../../../../apps/clara-ui/src/browser/index.js"
import { contextCall } from "./context-engine.ts"

export const UNKNOWN_MODEL_PLANNING_CONTEXT = 16_384
export function estimateTokens(messages: OpenAI.Chat.ChatCompletionMessageParam[]): number {
	return contextCall("estimate", [messages, [], "messages"])
}
export function estimateRequestTokens(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	tools: OpenAI.Chat.ChatCompletionTool[] = [],
): number {
	return contextCall("estimate", [messages, tools, "request"])
}
export function estimateRequestSafetyTokens(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	tools: OpenAI.Chat.ChatCompletionTool[] = [],
): number {
	return contextCall("estimate", [messages, tools, "safety"])
}
export function contextSafetyMargin(contextWindow: number): number {
	return contextCall("margin", [contextWindow])
}
export function resolveEffectiveContextWindow(
	configuredSize: number | undefined,
	modelContextWindow: number | undefined,
): number | undefined {
	return contextCall<number | null>("window", [configuredSize, modelContextWindow]) ?? undefined
}
export function resolvePlanningContextWindow(
	configuredSize: number | undefined,
	modelContextWindow: number | undefined,
): number {
	return contextCall("planning-window", [configuredSize, modelContextWindow])
}
export function isContextSizeError(error: unknown): boolean {
	return contextCall("context-size-error", [errorMessage(error)])
}
