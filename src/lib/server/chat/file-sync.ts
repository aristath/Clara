import { createHash } from "node:crypto"
import { join } from "node:path"
import { readChatRecord, writeChatRecord } from "./file-records"

export interface ChatSyncIndex {
	known: Record<string, string>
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
		index.deletes.push({ seq: ++index.sequence, id: Number(id) })
		delete index.known[id]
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
