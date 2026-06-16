import { normalizeContent, textContent, type LocalChatMessage, type Message } from "@clara/shared"

export function messageFromRow(message: Message): LocalChatMessage {
	return {
		id: message.id,
		role: message.role,
		content: normalizeContent(message.content),
	}
}

export function isMessageStreaming(
	message: LocalChatMessage,
	index: number,
	count: number,
	isRunning: boolean,
): boolean {
	return isRunning && index === count - 1 && message.role === "assistant"
}

function textContentFromPart(part: ReturnType<typeof normalizeContent>["parts"][number]): string {
	return part.type === "text" ? part.text : ""
}

export function hasMessageBody(message: LocalChatMessage): boolean {
	const content = normalizeContent(message.content)
	return content.parts.some((part) => part.type === "image" || textContentFromPart(part).trim().length > 0)
}

export function roleLabel(role: LocalChatMessage["role"]): string {
	return role === "assistant" ? "Clara" : "You"
}

export { textContent }
