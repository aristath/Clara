import { conversationQuery } from "./conversation-engine.ts"

/** The native owner shares continuation detection with reading and context. */
export function isContinuation(text: string): boolean {
	return conversationQuery({ op: "is-continuation", text })
}
