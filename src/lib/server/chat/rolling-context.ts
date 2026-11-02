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
	const protectedSet = new Set(options.protectedMessages ?? [])
	const identities = new Map<Message, number>()
	for (const [index, message] of messages.entries()) if (!identities.has(message)) identities.set(message, index)
	const selected = contextCall<{
		messages: (Message | null)[]
		indices: number[]
		sourceIndices: number[]
		recollectionReferences: ({ messageId: number; memoryId: string } | null)[]
		omittedMessages: number
		safetyTokens: number
		memoryOmissions: MemoryOmission[]
	}>("rolling", [
		messages,
		{
			tokenLimit: options.tokenLimit,
			tools: options.tools,
			identities: messages.map((message) => identities.get(message)),
			recollectionIndices: messages.flatMap((message, index) => (isRecollection(message) ? [index] : [])),
			references: messages.map((m) => messageReference(m)),
			protectedIndices: messages.flatMap((m, i) => (protectedSet.has(m) ? [i] : [])),
			recollections: [...(options.recollections ?? [])],
		},
	])
	return {
		messages: selected.messages.map((message, at) => {
			const index = selected.indices[at]
			const projected: Message =
				index < 0
					? message!
					: message
						? inheritMessageReference(messages[index], { ...messages[index], ...message } as Message)
						: messages[index]
			const memory = selected.recollectionReferences[at]
			return memory ? tagRecollection(projected, memory) : projected
		}),
		sourceMessages: selected.sourceIndices.map((index) => messages[index]),
		omittedMessages: selected.omittedMessages,
		safetyTokens: selected.safetyTokens,
		memoryOmissions: selected.memoryOmissions,
	}
}
