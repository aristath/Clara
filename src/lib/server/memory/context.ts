import { chatStore, onChatMessageFinalized, type FileChatStore } from "../chat/file-store"
import { domainQueryAsync } from "../core/domain-client"

async function recall(command: string, fields: Record<string, unknown> = {}): Promise<void> {
	const reply = await domainQueryAsync({ domain: "chat-background", command, ...fields })
	if (reply.error) throw new Error(reply.error)
}

/** Opening/finalizing a chat warms its native context without changing its transcript. */
export function prepareChatRecall(sessionId: string, files: FileChatStore = chatStore()): Promise<void> {
	return recall("recall", { user: files.userId, directory: files.directory, sessionId })
}

let unsubscribe: (() => void) | undefined
export function startMemoryRecall(): void {
	if (unsubscribe) return
	// Remaining TS producers relay only the finalized-message fact. Go owns
	// eligibility, coalescing, context preparation and resource cleanup.
	unsubscribe = onChatMessageFinalized((files, sessionId) => {
		void recall("recall", {
			user: files.userId,
			directory: files.directory,
			sessionId,
			automatic: true,
		}).catch(() => console.warn("Chat memory preparation failed; the next request can retry"))
	})
	void recall("start-recall").catch((error: unknown) => console.warn("Chat recall start deferred:", error))
}

export async function stopMemoryRecall(): Promise<void> {
	unsubscribe?.()
	unsubscribe = undefined
	await recall("stop-recall")
}
