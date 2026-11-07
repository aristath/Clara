import { liveRunRead } from "../chat/live-engine.ts"
import { chatsDirectory } from "../chat/file-store.ts"
import type { RunViewEvent, RunViewRecord } from "./runs-view"

export interface FileRunRecord extends RunViewRecord {
	sequenceId: number
}
export function allChatRunRecords(directory = chatsDirectory()): FileRunRecord[] {
	return liveRunRead("records", { directory, includeInternal: true, sequenceOnly: true })
}
export function listChatRunRecords(limit = 50): RunViewRecord[] {
	return liveRunRead("records", { limit })
}
export function getChatRunRecord(id: string, includeInternal = false): RunViewRecord | null {
	return liveRunRead("record", { id, includeInternal })
}
export function listChatRunEvents(id: string, limit = 500): RunViewEvent[] {
	return liveRunRead("events", { id, limit })
}
