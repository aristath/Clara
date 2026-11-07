import { conversationStateQuery } from "./state-engine.ts"
import type { FileChatStore } from "./file-store.ts"
import { emitActivity } from "../observability/activity.ts"
import { removeContextSnapshot } from "./context-snapshot.ts"
import { error } from "../http-kit.ts"
import { ChatFileError } from "./document.ts"

export interface MutationResult<T> {
	value: T
	changed: string[]
	finalized?: string[]
	readUpdated?: string[]
	invalidateContext?: boolean
	clearCaches?: boolean
}

/** Durable decisions stay in the conversation owner; Core publishes its saved changes. */
export function mutateConversation<T>(
	files: FileChatStore,
	command: string,
	fields: Record<string, unknown> = {},
	committed?: (value: T) => void,
): T {
	let result: MutationResult<T>
	let changed = false
	try {
		const prepared = conversationStateQuery<{ request?: Record<string, unknown>; result?: MutationResult<T> }>(
			"prepare-mutation",
			{
				directory: files.directory,
				userId: files.userId,
				updateReadState: files.notificationsEnabled,
				command,
				...fields,
				now: fields.now ?? Date.now(),
			},
		)
		if (prepared.result) return prepared.result.value
		fields = prepared.request!

		result = conversationStateQuery<MutationResult<T>>("mutation", fields, () => {
			changed = true
		})
	} catch (cause) {
		// Multi-chat focus changes may have published before a later write failed.
		// Let live listeners observe that saved state even when retry is deferred.
		if (changed) files.notifyNativeSessionChange()
		if (cause instanceof Error && typeof (cause as Error & { historyError?: string }).historyError === "string")
			throw new ChatFileError((cause as Error & { historyError: string }).historyError, cause)
		if (cause instanceof Error && (cause as Error & { conflict?: boolean }).conflict) error(409, cause.message)
		throw cause
	}
	committed?.(result.value)
	publishConversationMutation(files, fields, result)
	return result.value
}

/** Execution-host subscriptions and context files remain with their current host. */
export function publishConversationMutation(
	files: FileChatStore,
	fields: Record<string, unknown>,
	result: MutationResult<unknown>,
): void {
	if (typeof fields.sessionId === "string") {
		if (result.clearCaches || result.invalidateContext) removeContextSnapshot(files.directory, fields.sessionId)
	}
	if (files.notificationsEnabled)
		for (const id of result.readUpdated ?? [])
			void emitActivity({ type: "chat.read-state.updated", userId: files.userId, sessionId: id })
	for (const id of result.changed) files.notifyNativeSessionChange(result.finalized?.includes(id) ? id : undefined)
}
