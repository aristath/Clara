import { contextCall } from "./context-engine.ts"
import type OpenAI from "openai"

type Message = OpenAI.Chat.ChatCompletionMessageParam
const originalMessages = new WeakMap<Message, Message>()
const references = new WeakMap<Message, MessageReference>()
export function messageReference(message: Message): MessageReference | undefined {
	return references.get(message)
}
export function tagMessageReference(message: Message, reference: MessageReference): Message {
	references.set(message, reference)
	return message
}
export function inheritMessageReference(source: Message, target: Message): Message {
	const reference = references.get(source)
	return reference ? tagMessageReference(target, reference) : target
}

/** Recover literal content for internal consumers without parsing or trusting header-like user text. */
export function withoutMessageReference(message: Message): Message {
	return originalMessages.get(message) ?? message
}

export interface MessageReference {
	sessionId: string
	messageId: number
	createdAt?: number
	compacted?: boolean
}

/** Native, request-only reasoning, kept separate from the participant's visible words. */
export function messageReasoning(message: Message): string {
	return message.role === "assistant" && "reasoning" in message && typeof message.reasoning === "string"
		? message.reasoning
		: ""
}

/** Restore the selected response's saved thinking in the model template's native field. */
export function withNativeReasoning(message: Message): Message {
	const restored = contextCall<Message | null>("native-reasoning", [message])
	return restored ? inheritMessageReference(message, { ...message, ...restored } as Message) : message
}

/** Remove archived reasoning from the model projection; the transcript is unchanged. */
export function withoutArchivedReasoning(message: Message): Message {
	const content = contextCall<{ content?: unknown }>("archived", [message]).content
	return content === message.content ? message : inheritMessageReference(message, { ...message, content } as Message)
}

/** Only trusted record identities enter here. Never infer provenance by parsing message text. */
export function withMessageReference(message: Message, reference?: MessageReference): Message | null {
	const projected = contextCall<{ tagged?: boolean; drop?: boolean; content?: string }>("project-reference", [
		message,
		reference,
	])
	if (projected.drop) return null
	if (!projected.tagged || !reference) return message
	const visible = Object.hasOwn(projected, "content")
		? inheritMessageReference(message, { ...message, content: projected.content } as Message)
		: message

	tagMessageReference(visible, reference)
	originalMessages.set(visible, visible)
	return visible
}

/** A separate request-only observation identifies the source; neither speaker authored it. */
export function sourceObservation(
	reference: MessageReference,
	role: "user" | "assistant",
	origin?: "scheduler" | "inner_voice",
): Message {
	return tagMessageReference(contextCall("source-observation", [reference, role, origin]), reference)
}
