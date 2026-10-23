export type ChatBrain = "normal" | "subconscious"

/** Old chats, or unknown metadata from another client, use the configured normal model. */
export function resolveChatBrain(value: unknown): ChatBrain {
	return value === "subconscious" ? "subconscious" : "normal"
}
