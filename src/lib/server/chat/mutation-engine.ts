import { conversationStateQuery } from "./state-engine.ts"
import type { FileChatStore } from "./file-store.ts"
import { randomUUID } from "node:crypto"
import { emitActivity } from "../observability/activity.ts"
import { clearMessageEmbeddings, invalidateMessageEmbeddings } from "./message-embeddings.ts"
import { removeContextSnapshot } from "./context-snapshot.ts"
import { error } from "../http-kit.ts"
import { ChatFileError } from "./document.ts"

interface MutationResult<T> {
	value: T
	changed: string[]
	finalized?: string[]
	readUpdated?: string[]
	pruned?: number[]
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
	if (command === "reaction" && !fields.sessionId) {
		const target = mutateConversation<{ sessionId: string; observed: string } | null>(files, "reaction-target", {
			messageId: fields.messageId,
		})
		if (!target) return false as T
		fields = { ...fields, ...target }
	}
	if (command === "replace" || command === "clear" || command === "delete") {
		// Retain the native queue boundary along with the source fingerprint. A
		// lost reply must not invalidate newer accepted input during reconciliation.
		const target = mutateConversation<{ observed: string; cutoff: number } | null>(files, "history-target", {
			sessionId: fields.sessionId,
			deleting: command === "delete",
		})
		if (!target) return false as T
		fields = { ...fields, ...target }
	}
	let result: MutationResult<T>
	let changed = false
	try {
		result = conversationStateQuery<MutationResult<T>>(
			"mutation",
			{
				directory: files.directory,
				updateReadState: files.notificationsEnabled,
				command,
				...(fields.observed === undefined &&
				typeof fields.sessionId === "string" &&
				["append", "session-update", "delete", "reaction"].includes(command)
					? { observed: files.historyRevision(fields.sessionId) }
					: {}),
				...fields,
				now: fields.now ?? Date.now(),
				...(command === "append" && !fields.requestId ? { requestId: `mutation:${randomUUID()}` } : {}),
				...(command === "replace" && !fields.intentId ? { intentId: `mutation:${randomUUID()}` } : {}),
			},
			() => {
				changed = true
			},
		)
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
	if (typeof fields.sessionId === "string") {
		if (result.clearCaches) clearMessageEmbeddings(files.directory, fields.sessionId)
		else if (result.pruned?.length) invalidateMessageEmbeddings(files.directory, fields.sessionId, result.pruned)
		if (result.clearCaches || result.invalidateContext) removeContextSnapshot(files.directory, fields.sessionId)
	}
	if (files.notificationsEnabled)
		for (const id of result.readUpdated ?? [])
			emitActivity({ type: "chat.read-state.updated", userId: files.userId, sessionId: id })
	for (const id of result.changed) files.notifyNativeSessionChange(result.finalized?.includes(id) ? id : undefined)
	return result.value
}
