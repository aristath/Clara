import type OpenAI from "openai"
import { responseCall } from "./response-engine.ts"
import { materializeMessages, type MessageProjection } from "./tool-call-history.ts"
type Message = OpenAI.Chat.ChatCompletionMessageParam
export function rejectsSystemMessages(error: unknown): boolean {
	if (!error || typeof error !== "object") return false
	const value = error as { status?: unknown; message?: unknown; error?: { message?: unknown } }
	return responseCall("rejects-system", [
		{
			...(value.status === undefined ? {} : { status: value.status }),
			message: value.message,
			error: { message: value.error?.message },
		},
	])
}
export function fallbackSystemMessages(messages: Message[]): Message[] | null {
	const plan = responseCall<MessageProjection[] | null>("system-fallback", [messages])
	return plan ? materializeMessages(plan, messages) : null
}
