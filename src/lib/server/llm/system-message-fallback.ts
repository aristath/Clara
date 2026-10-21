import type OpenAI from "openai"

type Message = OpenAI.Chat.ChatCompletionMessageParam

/** Retry only a formatter's role rejection, never an unrelated generation failure. */
export function rejectsSystemMessages(error: unknown): boolean {
	if (!error || typeof error !== "object") return false
	const value = error as { status?: number; message?: string; error?: { message?: string } }
	if (value.status !== undefined && ![400, 422, 500].includes(value.status)) return false
	const text = [value.message, value.error?.message].filter(Boolean).join(" ")
	return (
		/system\s+(?:messages?|roles?|prompts?)[^\n]*(?:beginning|first|start|middle|position|not allowed|not supported|unsupported|only)/i.test(
			text,
		) ||
		/(?:unexpected|unsupported|invalid)[^\n]*(?:role[^\n]*system|system[^\n]*role)/i.test(text) ||
		/roles?\s+must\s+alternate/i.test(text) ||
		/no user (?:query|message) found/i.test(text)
	)
}

/** Preserve order, native tool pairs and the initial system message. Request-only. */
export function fallbackSystemMessages(messages: Message[]): Message[] | null {
	if (!messages.some((message, index) => index > 0 && message.role === "system")) return null
	return messages.map((message, index): Message => {
		if (message.role !== "system" || index === 0) return message
		const label = "Runtime message (system-role fallback; not spoken by the user):\n"
		return {
			role: "user",
			name: message.name ?? "clara_runtime",
			content:
				typeof message.content === "string"
					? label + message.content
					: [{ type: "text", text: label }, ...message.content],
		}
	})
}
