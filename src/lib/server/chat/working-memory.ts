import { documentSnapshot, updateDocument } from "./document.ts"
import { chatStore } from "./file-store.ts"
import { isToolAllowed } from "@clara/shared"
import { previewText, MODEL_RESULT_BYTES } from "../tools/result-context"
import type { ToolPermissionScope } from "../tools/permissions"
import { readerContext } from "./message-reader"

export const WORKING_MEMORY_TOOLS = ["conversation_memory_read", "conversation_memory_write"] as const

// eslint-disable-next-line @typescript-eslint/require-await -- Keep async error delivery for callers; the document transaction is synchronous.
export async function readWorkingMemory(sessionId: string): Promise<string> {
	return documentSnapshot(chatStore().directory, sessionId)?.note ?? ""
}
// eslint-disable-next-line @typescript-eslint/require-await -- Keep async error delivery for callers; the document transaction is synchronous.
export async function writeWorkingMemory(sessionId: string, content: string): Promise<void> {
	if (
		!updateDocument(chatStore().directory, sessionId, (chat) => {
			chat.note = content
		})
	)
		throw new Error("Conversation not found")
}

/** Reload outside the rolling window; a transient file failure keeps the last readable note. */
export function createWorkingMemoryLoader(sessionId?: string, scope?: ToolPermissionScope) {
	let lastContent = ""
	return async (maxBytes = MODEL_RESULT_BYTES): Promise<string> => {
		if (!sessionId || (scope && !isToolAllowed(scope.settings, scope.profile, "conversation_memory_read")))
			return ""
		try {
			lastContent = await readWorkingMemory(sessionId)
		} catch (error) {
			console.warn("Conversation memory reload skipped; continuing with the last readable note:", error)
		}
		const content = previewText(lastContent, maxBytes)
		let reader: Record<string, unknown> | undefined
		try {
			reader = readerContext(sessionId)
		} catch {
			/* A damaged archive must not discard the last readable note. */
		}
		return JSON.stringify({
			content,
			...(reader ? { reader } : {}),
			...(content !== lastContent ? { truncated: true, continuation_offset: [...content].length } : {}),
		})
	}
}
