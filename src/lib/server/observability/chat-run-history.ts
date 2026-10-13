import { sessionIsLocked } from "../chat/privacy.ts"
import { isInternalSessionMetadata } from "../chat/internal-sessions.ts"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { chatStore, chatsDirectory } from "../chat/file-store.ts"
import { readChatRecord, writeChatRecord } from "../chat/file-records.ts"
import { currentUserId } from "../core/users.ts"
import { publishSyncAvailable } from "../sync/change-signal.ts"
import type { RunViewEvent, RunViewRecord, RunViewStatus } from "./runs-view"

export interface FileRunRecord extends RunViewRecord {
	sequenceId: number
}
function directory(userId = currentUserId()) {
	return join(chatsDirectory(userId), ".runs")
}
function path(id: string, userId = currentUserId()) {
	if (!/^[a-zA-Z0-9_-]{1,180}$/.test(id)) throw new Error("Invalid chat run ID")
	return join(directory(userId), `${id}.json`)
}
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
		sequenceId: chatStore().nextMessageId(),
	}
	writeChatRecord(path(input.id), record)
	publishSyncAvailable(currentUserId(), "runs")
	return record
}
export function finishChatRunRecord(
	id: string,
	status: RunViewStatus,
	error?: string | null,
	userId = currentUserId(),
): void {
	const record = readChatRecord<FileRunRecord>(path(id, userId))
	if (!record) return
	writeChatRecord(path(id, userId), { ...record, status, error: error ?? null, updatedAt: Date.now() })
	publishSyncAvailable(userId, "runs")
}
export function allChatRunRecords(chatsRoot = chatsDirectory()): FileRunRecord[] {
	const root = join(chatsRoot, ".runs")
	if (!existsSync(root)) return []
	return readdirSync(root)
		.filter((name) => name.endsWith(".json") && !name.endsWith(".events.json"))
		.map((name) => readChatRecord<FileRunRecord>(join(root, name))!)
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
	const record = readChatRecord<FileRunRecord>(path(id))
	if (
		!includeInternal &&
		record?.refId &&
		(isInternalSessionMetadata(chatStore().session(record.refId)?.meta) ||
			(chatStore().session(record.refId) && sessionIsLocked(chatStore().session(record.refId)!)))
	)
		return null
	return record
}
export function listChatRunEvents(runId: string, limit = 500): RunViewEvent[] {
	const events = readChatRecord<RunViewEvent[]>(path(runId).replace(/\.json$/, ".events.json")) ?? []
	return events.slice(0, limit)
}
