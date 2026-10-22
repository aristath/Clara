import { firstNonEmpty } from "./strings.ts"

export interface ChatCompactionSettings {
	recentMessages: number
	model: string
	prompt: string
}

export const DEFAULT_CHAT_COMPACTION: Readonly<ChatCompactionSettings> = {
	recentMessages: 10,
	model: "subconcious",
	prompt: "Summarize the meaning of this message into a single short paragraph using as few words as possible, preserving the conversational thread.",
}

export function resolveChatCompaction(value?: Partial<ChatCompactionSettings>): ChatCompactionSettings {
	const recentMessages = value?.recentMessages ?? DEFAULT_CHAT_COMPACTION.recentMessages
	return {
		recentMessages:
			Number.isSafeInteger(recentMessages) && recentMessages >= 0
				? recentMessages
				: DEFAULT_CHAT_COMPACTION.recentMessages,
		model: firstNonEmpty(value?.model) ?? DEFAULT_CHAT_COMPACTION.model,
		prompt: firstNonEmpty(value?.prompt) ?? DEFAULT_CHAT_COMPACTION.prompt,
	}
}
