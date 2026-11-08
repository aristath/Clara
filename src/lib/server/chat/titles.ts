import type { FileChatStore } from "./file-store"
import { mutateConversation } from "./mutation-engine.ts"

/**
 * Replace legacy placeholders and date stamps without touching explicit names.
 * This is synchronous so every web/API listing immediately becomes useful,
 * even when the LLM is temporarily unavailable.
 */
export function repairPendingChatTitles(store: FileChatStore): number {
	const targets = mutateConversation<unknown[]>(store, "title-repairs")
	return targets.length ? mutateConversation(store, "repair-titles", { targets }) : 0
}
