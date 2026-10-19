import { existsSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { ChatContextSnapshot } from "@clara/shared"
import { assertChatDirectory, readChatRecord, writeChatRecord } from "./file-records.ts"
import { compactSource } from "./compact-view.ts"
import type { FileChatMessage } from "./markdown"

function snapshotPath(directory: string, sessionId: string): string {
	if (!/^[a-zA-Z0-9_-]{1,180}$/.test(sessionId)) throw new Error("Invalid context conversation ID")
	return join(directory, ".context", `${sessionId}.json`)
}

/** Retain only the latest actual request per conversation; this is a private derived record. */
export function saveContextSnapshot(directory: string, sessionId: string, snapshot: ChatContextSnapshot): void {
	try {
		writeChatRecord(snapshotPath(directory, sessionId), snapshot)
	} catch {
		console.warn("Could not save the latest model context for inspection")
	}
}

export function readContextSnapshot(directory: string, sessionId: string): ChatContextSnapshot | null {
	try {
		const value = readChatRecord<ChatContextSnapshot>(snapshotPath(directory, sessionId))
		return value?.source === "sent" &&
			Number.isFinite(value.capturedAt) &&
			typeof value.request?.model === "string" &&
			Array.isArray(value.request.messages)
			? value
			: null
	} catch {
		return null
	}
}

export function removeContextSnapshot(directory: string, sessionId: string): void {
	const path = snapshotPath(directory, sessionId)
	assertChatDirectory(join(directory, ".context"))
	rmSync(path, { force: true })
}

/** Appending messages keeps the historical snapshot; deleting/editing final text invalidates it. */
export function invalidateContextSnapshot(
	directory: string,
	sessionId: string,
	previous: FileChatMessage[],
	current: FileChatMessage[],
): void {
	if (!existsSync(snapshotPath(directory, sessionId))) return
	const byId = new Map(current.map((m) => [m.id, m]))
	if (
		previous.some(
			(old) =>
				old.state === "final" && (!byId.has(old.id) || compactSource(old) !== compactSource(byId.get(old.id)!)),
		)
	)
		removeContextSnapshot(directory, sessionId)
}
