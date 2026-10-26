import { chatStore, chatsDirectory } from "./file-store"
import { documentIndex, documentSnapshot, updateDocument } from "./document.ts"
import { createHash } from "node:crypto"
import { normalizeContent } from "@clara/shared"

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
export function queuedRecords(): QueueRow[] {
	return documentIndex(chatsDirectory())
		.flatMap((chat) =>
			Object.values(chat.state?.queue ?? {}).map((value) => {
				const row = value as QueueRow
				const message =
					row.status !== "done" && !row.content && row.message_id !== null
						? documentSnapshot(chatsDirectory(), chat.metadata.id)?.messages.find(
								(message) => message.id === row.message_id,
							)
						: undefined
				return {
					...row,
					options: row.options ?? "{}",
					content: row.content ?? JSON.stringify(message?.content ?? { version: 3, parts: [] }),
				}
			}),
		)
		.sort((a, b) => a.id - b.id)
}
export function queueRecord(id: number): QueueRow | null {
	return queuedRecords().find((row) => row.id === id) ?? null
}
export function queueReceipt(requestId: string): QueueRow | null {
	return queuedRecords().find((row) => row.request_id === requestId) ?? null
}
export function saveQueueRecord(row: QueueRow): void {
	if (
		!updateDocument(chatsDirectory(), row.session_id, (chat) => {
			const saved: Partial<QueueRow> = { ...row }
			saved.content_hash ??= createHash("sha256").update(row.content).digest("hex")
			saved.content = JSON.stringify(normalizeContent(row.content))
			if (row.status === "done") delete saved.options
			if (
				row.status === "done" ||
				(row.message_id !== null && chat.messages.some((message) => message.id === row.message_id))
			)
				delete saved.content
			;((chat.state ??= {}).queue ??= {})[String(row.id)] = saved
		})
	)
		throw new Error("Conversation not found")
}
export function queueContentMatches(row: QueueRow, content: string): boolean {
	return row.content_hash
		? row.content_hash === createHash("sha256").update(content).digest("hex")
		: row.content === content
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
			updateDocument(chatsDirectory(), sessionId, (chat) => {
				delete chat.state?.queue?.[String(row.id)]
			})
}

/** Keep send receipts so a lost acknowledgement cannot resurrect a discarded request. */
export function discardQueuedHistory(sessionId: string, throughId: number): void {
	for (const row of queuedRecords())
		if (row.session_id === sessionId && row.id <= throughId && row.status !== "done")
			updateQueueRecord(row.id, { status: "done", error: "Conversation history was edited" })
}
