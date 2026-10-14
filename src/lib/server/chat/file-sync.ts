import { createHash } from "node:crypto"
import { join } from "node:path"
import { readChatRecord, writeChatRecord } from "./file-records"

export interface ChatSyncIndex {
	known: Record<string, string>
	messageSessions?: Record<string, string>
	sequence: number
	highWater: number
	updates: { seq: number; id: number }[]
	deletes: { seq: number; id: number }[]
}
/** Reconcile file changes, including external edits, into the existing phone cursor protocol. */
export function reconcileChatSync(
	directory: string,
	entity: "messages" | "runs",
	rows: Map<number, Record<string, unknown>>,
	appendHighWater = 0,
	unreadableSessions: ReadonlySet<string> = new Set(),
): ChatSyncIndex {
	const path = join(directory, ".sync", `${entity}.json`)
	const index = readChatRecord<ChatSyncIndex>(path) ?? {
		known: {},
		sequence: 0,
		highWater: 0,
		updates: [],
		deletes: [],
	}
	let changed = false
	for (const [id, row] of rows) {
		if (entity === "messages" && typeof row.session_id === "string") {
			index.messageSessions ??= {}
			if (index.messageSessions[id] !== row.session_id) {
				index.messageSessions[id] = row.session_id
				changed = true
			}
		}
		const hash = createHash("sha256").update(JSON.stringify(row)).digest("hex")
		if (index.known[id] !== hash) {
			if (index.known[id] !== undefined || id <= index.highWater)
				index.updates.push({ seq: ++index.sequence, id })
			index.known[id] = hash
			changed = true
		}
	}
	for (const id of Object.keys(index.known)) {
		if (rows.has(Number(id))) continue
		const sessionId = index.messageSessions?.[id]
		// Older indexes lack ownership for missing rows: preserve those until the
		// damaged file is repaired instead of guessing that its messages were deleted.
		if (entity === "messages" && unreadableSessions.size && (!sessionId || unreadableSessions.has(sessionId)))
			continue
		index.deletes.push({ seq: ++index.sequence, id: Number(id) })
		delete index.known[id]
		if (index.messageSessions) delete index.messageSessions[id]
		changed = true
	}
	const highWater = [...rows.keys()].reduce(
		(maximum, id) => Math.max(maximum, id),
		Math.max(index.highWater, appendHighWater),
	)
	if (highWater !== index.highWater) {
		index.highWater = highWater
		changed = true
	}
	if (changed) writeChatRecord(path, index)
	return index
}
