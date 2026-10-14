import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import { chatStore, chatsDirectory } from "./file-store"
import { readChatRecord, writeChatRecord } from "./file-records"

export interface QueueRow {
	id: number
	request_id: string
	session_id: string
	content: string
	options: string
	status: "queued" | "running" | "done" | "failed"
	message_id: number | null
	run_id: string | null
	error: string | null
	created_at: number
}
function directory() {
	return join(chatsDirectory(), ".queue")
}
function path(id: number) {
	if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid queue ID")
	return join(directory(), `${id}.json`)
}
export function queuedRecords(): QueueRow[] {
	if (!existsSync(directory())) return []
	return readdirSync(directory())
		.filter((name) => /^\d+\.json$/.test(name))
		.map((name) => readChatRecord<QueueRow>(path(Number(name.slice(0, -5))))!)
		.sort((a, b) => a.id - b.id)
}
export function queueRecord(id: number): QueueRow | null {
	return readChatRecord<QueueRow>(path(id))
}
export function queueReceipt(requestId: string): QueueRow | null {
	return queuedRecords().find((row) => row.request_id === requestId) ?? null
}
export function saveQueueRecord(row: QueueRow): void {
	writeChatRecord(path(row.id), row)
}
export function updateQueueRecord(id: number, changes: Partial<QueueRow>): boolean {
	const row = queueRecord(id)
	if (!row) return false
	if (changes.id !== undefined && changes.id !== id) throw new Error("Cannot change queue identity")
	saveQueueRecord({ ...row, ...changes })
	return true
}
export function createQueueRecord(input: Omit<QueueRow, "id">): QueueRow {
	const row = { ...input, id: chatStore().nextMessageId() }
	saveQueueRecord(row)
	return row
}
export function clearQueueRecords(sessionId: string, messageIds?: ReadonlySet<number>): void {
	for (const row of queuedRecords())
		if (
			row.session_id === sessionId &&
			(!messageIds || (row.message_id !== null && messageIds.has(row.message_id)))
		)
			rmSync(path(row.id))
}

/** Keep send receipts so a lost acknowledgement cannot resurrect a discarded request. */
export function discardQueuedHistory(sessionId: string, throughId: number): void {
	for (const row of queuedRecords())
		if (row.session_id === sessionId && row.id <= throughId && row.status !== "done")
			updateQueueRecord(row.id, { status: "done", error: "Conversation history was edited" })
}
