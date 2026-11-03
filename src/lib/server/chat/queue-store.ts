import { chatStore } from "./file-store.ts"
import { conversationStateQuery } from "./state-engine.ts"

export interface QueueRow {
	id: number
	request_id: string
	session_id: string
	content: string
	content_hash?: string
	options: string
	status: "queued" | "running" | "done" | "failed"
	message_id: number | null
	run_id: string | null
	error: string | null
	created_at: number
}

export function queueQuery<T>(command: string, fields: Record<string, unknown> = {}): T {
	const store = chatStore()
	return conversationStateQuery("queue", { command, directory: store.directory, ...fields }, () =>
		store.notifyNativeSessionChange(command === "steer" ? (fields.sessionId as string | undefined) : undefined),
	)
}
export function queuedRecords(sessionId?: string): QueueRow[] {
	return sessionId === undefined ? queueQuery("list") : queueQuery("session", { sessionId })
}
export function queueRecord(id: number): QueueRow | null {
	return queueQuery("read", { id })
}
export function queueReceipt(requestId: string): QueueRow | null {
	return queueQuery("read", { requestId })
}
export function updateQueueRecord(
	id: number,
	changes: Partial<QueueRow>,
	expectedStatus?: QueueRow["status"],
): boolean {
	return queueQuery("update", { id, changes, expectedStatus })
}
export function clearQueueRecords(sessionId: string): void {
	queueQuery("clear", { sessionId })
}
