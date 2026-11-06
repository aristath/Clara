import type OpenAI from "openai"
import { contextCall } from "./context-engine.ts"
import { messageReference, inheritMessageReference } from "./message-projection"
import { isRecollection, tagRecollection, type Recollection, type MemoryOmission } from "./related-memories"
export { withoutArchivedReasoning } from "./message-projection"
type Message = OpenAI.Chat.ChatCompletionMessageParam

export function rollingContext(
	messages: Message[],
	options: {
		tools?: OpenAI.Chat.ChatCompletionTool[]
		tokenLimit: number
		protectedMessages?: Message[]
		recollections?: ReadonlyMap<number, Recollection[]>
	},
): {
	messages: Message[]
	omittedMessages: number
	safetyTokens: number
	sourceMessages: Message[]
	memoryOmissions: MemoryOmission[]
} {
	return selectContext("rolling", messages, options)
}

export function selectContext(
	op: "rolling" | "system-context-project",
	messages: Message[],
	options: Parameters<typeof rollingContext>[1],
	frame?: unknown,
): ReturnType<typeof rollingContext> {
	const selected = contextCall<ContextSelection>(op, [messages, contextSelectionOptions(messages, options), frame])
	return decodeContextSelection(messages, selected)
}

export interface ContextSelection {
	messages: (Message | null)[]
	indices: number[]
	sourceIndices: number[]
	recollectionReferences: ({ messageId: number; memoryId: string } | null)[]
	omittedMessages: number
	safetyTokens: number
	memoryOmissions: MemoryOmission[]
	headerIndex?: number
	header?: Message
}

export function contextSelectionOptions(messages: Message[], options: Parameters<typeof rollingContext>[1]) {
	const protectedSet = new Set(options.protectedMessages ?? [])
	const identities = new Map<Message, number>()
	for (const [index, message] of messages.entries()) if (!identities.has(message)) identities.set(message, index)
	return {
		tokenLimit: options.tokenLimit,
		tools: options.tools,
		identities: messages.map((message) => identities.get(message)),
		recollectionIndices: messages.flatMap((message, index) => (isRecollection(message) ? [index] : [])),
		references: messages.map((m) => messageReference(m)),
		protectedIndices: messages.flatMap((m, i) => (protectedSet.has(m) ? [i] : [])),
		recollections: [...(options.recollections ?? [])],
	}
}
export function decodeContextSelection(
	messages: Message[],
	selected: ContextSelection,
): ReturnType<typeof rollingContext> {
	return {
		messages: selected.messages.map((message, at) => {
			const index = selected.indices[at]
			const projected: Message =
				index === selected.headerIndex && selected.header
					? selected.header
					: index < 0
						? message!
						: message
							? inheritMessageReference(messages[index], { ...messages[index], ...message } as Message)
							: messages[index]
			const memory = selected.recollectionReferences[at]
			return memory ? tagRecollection(projected, memory) : projected
		}),
		sourceMessages: selected.sourceIndices.map((index) =>
			index === selected.headerIndex && selected.header ? selected.header : messages[index],
		),
		omittedMessages: selected.omittedMessages,
		safetyTokens: selected.safetyTokens,
		memoryOmissions: selected.memoryOmissions,
	}
}
