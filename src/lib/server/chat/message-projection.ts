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
	if (message.role !== "assistant" || typeof message.content !== "string") return message
	const segments = reasoningSegments(message.content, true)
	const reasoning = segments
		.filter((segment) => segment.type === "REASONING")
		.map((segment) => segment.body)
		.join("\n")
		.trim()
	if (!reasoning) return message
	const restored = {
		...message,
		content: segments
			.filter((segment) => segment.type === "MESSAGE")
			.map((segment) => segment.body)
			.join(""),
		// vLLM maps this API field to reasoning_content for the model template.
		reasoning,
	}
	return inheritMessageReference(message, restored)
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
		!messageReasoning(visible) &&
		(visible.content === null || (typeof visible.content === "string" && !visible.content.trim()))
	)
		return null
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
	const created = reference.createdAt === undefined ? undefined : new Date(reference.createdAt)
	return tagMessageReference(
		{
			role: "system",
			name: "clara_runtime",
			content: runtimeData({
				kind: "message_source",
				session_id: reference.sessionId,
				message_id: reference.messageId,
				role,
				...(created && Number.isFinite(created.getTime())
					? { created_at: created.toISOString().replace(/\.\d{3}Z$/, "Z") }
					: {}),
				...(origin ? { origin } : {}),
				...(reference.compacted ? { compacted: true } : {}),
			}),
		},
		reference,
	)
}
