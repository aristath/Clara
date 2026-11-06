import { memoryContextFromSettings } from "@clara/shared"
import { chatStore, onChatMessageFinalized, type FileChatStore } from "../chat/file-store"
import { isInternalSessionMetadata, isInnerThoughtMetadata } from "../chat/internal-sessions"
import { loadSettings } from "../core/settings"
import { runWithUserContext } from "../core/users"

const preparing = new Map<string, Promise<void>>()
/** Opening/finalizing a chat warms its selected context. Nothing is written to its transcript. */
export function prepareChatRecall(sessionId: string, files: FileChatStore = chatStore()): Promise<void> {
	const key = `${files.directory}/${sessionId}`,
		existing = preparing.get(key)
	if (existing) return existing
	const chat = files.read(sessionId)
	if (
		!chat ||
		(isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)) &&
			!isInnerThoughtMetadata(JSON.stringify(chat.metadata.meta)))
	)
		return Promise.resolve()
	const task = runWithUserContext(files.userId, async () => {
		const settings = await loadSettings()
		if (!memoryContextFromSettings(settings).enabled) return
		const { prepareChatExecutionContext } = await import("../chat/context")
		const context = await prepareChatExecutionContext({
			sessionId,
			messages: [],
			signal: new AbortController().signal,
			retrieveMemories: true,
		})
		await context.mcpLease.release()
	}).finally(() => {
		if (preparing.get(key) === task) preparing.delete(key)
	})
	preparing.set(key, task)
	return task
}
let unsubscribe: (() => void) | undefined
export function startMemoryRecall(): void {
	if (unsubscribe) return
	unsubscribe = onChatMessageFinalized((files, id) => {
		void prepareChatRecall(id, files).catch(() =>
			console.warn("Chat memory preparation failed; the next request can retry"),
		)
	})
}
export async function stopMemoryRecall(): Promise<void> {
	unsubscribe?.()
	unsubscribe = undefined
	await Promise.allSettled(preparing.values())
}
