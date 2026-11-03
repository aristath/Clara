import { emitActivity } from "../observability/activity.ts"
import { chatStore, type FileChatStore } from "./file-store.ts"
import { conversationStateQuery } from "./state-engine.ts"
import { runningChatRunIds } from "./run-registry.ts"

export function recoverFileChats(
	files: FileChatStore = chatStore(),
	now = Date.now(),
	sessionIds?: string[],
): string[] {
	const result = conversationStateQuery<{
		changed: { id: string; finalized: boolean; readUpdated: boolean }[]
		diagnostics: { id: string; error: string }[]
	}>("chatRun", {
		command: "recover",
		directory: files.directory,
		now,
		liveRunIds: runningChatRunIds(files.userId),
		sessionIds,
		recovering: sessionIds !== undefined,
	})
	for (const row of result.changed) {
		files.notifyNativeSessionChange(row.finalized ? row.id : undefined)
		if (row.readUpdated) emitActivity({ type: "chat.read-state.updated", userId: files.userId, sessionId: row.id })
	}
	for (const row of result.diagnostics) console.warn(`Chat ${row.id}.md recovery deferred: ${row.error}`)
	return result.diagnostics.map((row) => row.id)
}
