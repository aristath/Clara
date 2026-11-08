import { executionHostIdentity } from "$lib/server/core/domain-client"
import { chatStore, chatsDirectory, FileChatStore } from "$lib/server/chat/file-store"
import { publishConversationMutation, type MutationResult } from "$lib/server/chat/mutation-engine"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
import { currentUserId } from "$lib/server/core/users"
import { emitActivity } from "$lib/server/observability/activity"

/** Remaining model and service callbacks use the shared native owners. */
export async function conversationEffect(action: string, args: Record<string, unknown>): Promise<unknown> {
	const sessionId = args.sessionId as string
	switch (action) {
		case "conversationAutonomyTimers": {
			const { reloadAutonomyTimers } = await import("$lib/server/autonomy/service")
			await reloadAutonomyTimers()
			return null
		}
		case "conversationContext": {
			chatStore().recoverPending()
			return {
				directory: chatStore().directory,
				notify: chatStore().notificationsEnabled,
				executionHost: executionHostIdentity,
			}
		}
		case "conversationChanges": {
			const fields = args.fields as Record<string, unknown>
			// This is a transport/subscription facade; its mutations still use
			// the same native owner. Keep explicit operator/test store scopes.
			const files =
				typeof fields.directory === "string" &&
				(fields.directory !== chatsDirectory() || fields.updateReadState === false)
					? new FileChatStore(fields.directory, currentUserId(), fields.updateReadState !== false)
					: chatStore()
			const result = args.result as MutationResult<unknown>
			if (files.notificationsEnabled)
				for (const id of result.readUpdated ?? [])
					await emitActivity({ type: "chat.read-state.updated", userId: files.userId, sessionId: id })
			publishConversationMutation(files, fields, { ...result, readUpdated: [] })
			return null
		}
		case "conversationVoice":
			await configureVoiceListener()
			return null
		case "conversationReadChanged":
			await emitActivity({ type: "chat.read-state.updated", userId: currentUserId(), sessionId })
			return null
	}
	throw new Error("Unknown conversation execution callback")
}
