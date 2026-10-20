import { runtimeData } from "@clara/shared"
import type OpenAI from "openai"
import { reasoningSegments } from "./reasoning-text"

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
	compacted?: boolean
}

/** Remove archived reasoning from the model projection; the transcript is unchanged. */
export function withoutArchivedReasoning(message: Message): Message {
	if (message.role !== "assistant" || typeof message.content !== "string") return message
	const content = reasoningSegments(message.content, true)
		.filter((segment) => segment.type === "MESSAGE")
		.map((segment) => segment.body)
		.join("")
	return content === message.content ? message : inheritMessageReference(message, { ...message, content })
}

/** Only trusted record identities enter here. Never infer provenance by parsing message text. */
export function withMessageReference(message: Message, reference?: MessageReference): Message | null {
	if (
		!reference?.sessionId ||
		!Number.isSafeInteger(reference.messageId) ||
		reference.messageId < 1 ||
		(message.role !== "user" && message.role !== "assistant")
	)
		return message
	// Strip reasoning before adding metadata, so a header cannot keep a reasoning-only row alive.
	const visible = withoutArchivedReasoning(message)
	if (
		visible.role === "assistant" &&
		!visible.tool_calls?.length &&
		(visible.content === null || (typeof visible.content === "string" && !visible.content.trim()))
	)
		return null
	tagMessageReference(visible, reference)
	originalMessages.set(visible, visible)
	return visible
}

/** A separate request-only observation identifies the source; neither speaker authored it. */
export function sourceObservation(reference: MessageReference, role: "user" | "assistant"): Message {
	return tagMessageReference(
		{
			role: "user",
			name: "clara_runtime",
			content: runtimeData({
				kind: "message_source",
				session_id: reference.sessionId,
				message_id: reference.messageId,
				role,
				...(reference.compacted ? { compacted: true } : {}),
			}),
		},
		reference,
	)
}
