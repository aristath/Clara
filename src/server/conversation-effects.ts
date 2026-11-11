import { executionHostIdentity } from "$lib/server/core/domain-client"
import { chatStore } from "$lib/server/chat/file-store"

/** Remaining model and service callbacks use the shared native owners. */
export function conversationEffect(action: string, _args: Record<string, unknown>): unknown {
	switch (action) {
		case "conversationContext": {
			chatStore().recoverPending()
			return {
				directory: chatStore().directory,
				notify: chatStore().notificationsEnabled,
				executionHost: executionHostIdentity,
			}
		}
	}
	throw new Error("Unknown conversation execution callback")
}
