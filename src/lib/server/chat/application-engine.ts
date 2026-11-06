import { conversationStateQuery } from "./state-engine.ts"
import { chatStore, ChatFileError } from "./file-store.ts"
import { currentUserId } from "../core/users.ts"

/** Application projections and their store reads share the native writer. */
export function conversationApplication<T>(command: string, fields: Record<string, unknown> = {}): T {
	const userId = currentUserId()
	try {
		return conversationStateQuery("application", {
			command,
			directory: chatStore().directory,
			userId,
			...fields,
		})
	} catch (cause) {
		if (cause instanceof Error && typeof (cause as Error & { historyError?: string }).historyError === "string")
			throw new ChatFileError((cause as Error & { historyError: string }).historyError, cause)
		throw cause
	}
}
