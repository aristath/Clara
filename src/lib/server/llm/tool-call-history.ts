import type OpenAI from "openai"
import { responseCall } from "./response-engine.ts"
type Message = OpenAI.Chat.ChatCompletionMessageParam
export function parseToolCallArguments(text: string): Record<string, unknown> {
	const value: unknown = JSON.parse(text)
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Tool arguments must be a JSON object")
	return value as Record<string, unknown>
}
export interface MessageProjection {
	index?: number
	withoutCalls?: boolean
	message?: Message
}
export function materializeMessages(plan: MessageProjection[], messages: Message[]): Message[] {
	return plan.map((item) => {
		if (item.message) return item.message
		const message = messages[item.index!]
		if (!item.withoutCalls) return message
		const { tool_calls: _, ...assistant } = message as OpenAI.Chat.ChatCompletionAssistantMessageParam
		return assistant
	})
}
export function normalizeToolCallHistory(messages: Message[]): Message[] {
	return materializeMessages(responseCall("history", [messages]), messages)
}
