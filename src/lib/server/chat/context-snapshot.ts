import type { ChatContextSnapshot } from "../../../../apps/clara-ui/src/browser/index.js"
import { contextOwnerSync } from "./context-owner.ts"
import type { FileChatMessage } from "./markdown"

/** Actual model requests are transient inspection data, never another archive. */
export function saveContextSnapshot(directory: string, sessionId: string, snapshot: ChatContextSnapshot): void {
	contextOwnerSync({ op: "sent-context", command: "save", directory, sessionId, snapshot })
}
export function readContextSnapshot(directory: string, sessionId: string): ChatContextSnapshot | null {
	return contextOwnerSync({ op: "sent-context", command: "read", directory, sessionId })
}
export function removeContextSnapshot(directory: string, sessionId: string): void {
	contextOwnerSync({ op: "sent-context", command: "remove", directory, sessionId })
}

/** Appending messages keeps the historical snapshot; deleting/editing final text invalidates it. */
export function invalidateContextSnapshot(
	directory: string,
	sessionId: string,
	previous: FileChatMessage[],
	current: FileChatMessage[],
): void {
	contextOwnerSync({ op: "sent-context", command: "invalidate", directory, sessionId, previous, current })
}
