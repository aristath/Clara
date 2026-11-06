import { conversationStateQuery } from "./state-engine.ts"
import { contextOwner } from "./context-owner.ts"
import { chatStore } from "./file-store.ts"
import { MODEL_RESULT_BYTES } from "../tools/result-context.ts"
import type { ToolPermissionScope } from "../tools/permissions.ts"

export const WORKING_MEMORY_TOOLS = ["conversation_memory_read", "conversation_memory_write"] as const

export async function readWorkingMemory(sessionId: string): Promise<string> {
	return conversationStateQuery("working-memory", { command: "read", directory: chatStore().directory, sessionId })
}
// eslint-disable-next-line @typescript-eslint/require-await -- Preserve asynchronous error delivery.
export async function writeWorkingMemory(sessionId: string, content: string): Promise<void> {
	conversationStateQuery("working-memory", { command: "write", directory: chatStore().directory, sessionId, content })
}

/** The run carries Go-authored state; the single owner reads and projects the note. */
export function createWorkingMemoryLoader(sessionId?: string, scope?: ToolPermissionScope) {
	let state: unknown
	return async (maxBytes = MODEL_RESULT_BYTES): Promise<string> => {
		const next = await contextOwner<{ value: string; state: unknown }>({
			op: "working-memory",
			directory: chatStore().directory,
			sessionId,
			scope,
			maxBytes,
			state,
		})
		state = next.state
		return next.value
	}
}
