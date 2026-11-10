import { executionHostIdentity } from "$lib/server/core/domain-client"
import { chatStore } from "$lib/server/chat/file-store"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"

/** Remaining model and service callbacks use the shared native owners. */
export async function conversationEffect(action: string, _args: Record<string, unknown>): Promise<unknown> {
	switch (action) {
		case "conversationContext": {
			chatStore().recoverPending()
			return {
				directory: chatStore().directory,
				notify: chatStore().notificationsEnabled,
				executionHost: executionHostIdentity,
			}
		}
		case "conversationVoice":
			await configureVoiceListener()
			return null
	}
	throw new Error("Unknown conversation execution callback")
}
