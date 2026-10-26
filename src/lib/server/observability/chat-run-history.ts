import { sessionIsLocked } from "../chat/privacy.ts"
import { isInternalSessionMetadata } from "../chat/internal-sessions.ts"
import { chatStore, chatsDirectory } from "../chat/file-store.ts"
import { documentIndex, updateDocument } from "../chat/document.ts"
import { currentUserId } from "../core/users.ts"
import type { RunViewEvent, RunViewRecord, RunViewStatus } from "./runs-view"
import { recentActivity } from "./activity.ts"

export interface FileRunRecord extends RunViewRecord {
	sequenceId: number
}
const transientRuns = new Map<string, FileRunRecord>()
const transientKey = (id: string, user = currentUserId()) => `${user}/${id}`
export function createChatRunRecord(input: { id: string; title: string; refId?: string | null }): RunViewRecord {
	const now = Date.now()
	const record: FileRunRecord = {
		id: input.id,
		kind: "chat",
		title: input.title,
		refId: input.refId ?? null,
		status: "running",
		summary: null,
		error: null,
		createdAt: now,
		updatedAt: now,
		sequenceId: input.refId ? chatStore().nextMessageId() : Date.now(),
	}
	if (!input.refId) {
		transientRuns.set(transientKey(input.id), record)
		return record
	}
	updateDocument(chatsDirectory(), input.refId, (chat) => {
		;((chat.state ??= {}).runs ??= {})[record.id] = record
	})
	return record
}
export function finishChatRunRecord(
	id: string,
	status: RunViewStatus,
	error?: string | null,
	userId = currentUserId(),
): void {
	const ephemeral = transientRuns.get(transientKey(id, userId))
	if (ephemeral) {
		transientRuns.set(transientKey(id, userId), {
			...ephemeral,
			status,
			error: error ?? null,
			updatedAt: Date.now(),
		})
		return
	}
	const record = allChatRunRecords(chatsDirectory(userId)).find((record) => record.id === id)
	if (record?.refId)
		updateDocument(chatsDirectory(userId), record.refId, (chat) => {
			chat.state!.runs![id] = { ...record, status, error: error ?? null, updatedAt: Date.now() }
		})
}
export function allChatRunRecords(chatsRoot = chatsDirectory()): FileRunRecord[] {
	return documentIndex(chatsRoot)
		.flatMap((chat) => Object.values(chat.state?.runs ?? {}) as FileRunRecord[])
		.sort((a, b) => b.sequenceId - a.sequenceId)
}
export function listChatRunRecords(limit = 50): RunViewRecord[] {
	return allChatRunRecords()
		.filter(
			(record) =>
				!record.refId ||
				(!isInternalSessionMetadata(chatStore().session(record.refId)?.meta) &&
					!(chatStore().session(record.refId) && sessionIsLocked(chatStore().session(record.refId)!))),
		)
		.sort((a, b) => b.updatedAt - a.updatedAt || b.sequenceId - a.sequenceId)
		.slice(0, limit)
}
export function getChatRunRecord(id: string, includeInternal = false): RunViewRecord | null {
	const record = transientRuns.get(transientKey(id)) ?? allChatRunRecords().find((record) => record.id === id)
	if (
		!includeInternal &&
		record?.refId &&
		(isInternalSessionMetadata(chatStore().session(record.refId)?.meta) ||
			(chatStore().session(record.refId) && sessionIsLocked(chatStore().session(record.refId)!)))
	)
		return null
	return record ?? null
}
export function listChatRunEvents(runId: string, limit = 500): RunViewEvent[] {
	return recentActivity()
		.filter(
			(item) => item.event.runId === runId && item.event.userId === currentUserId() && item.type !== "llm.token",
		)
		.slice(0, limit)
		.map((item) => ({
			id: item.seq,
			runId,
			eventType: item.type,
			payload: item.event,
			createdAt: Date.parse(item.ts),
		}))
}
