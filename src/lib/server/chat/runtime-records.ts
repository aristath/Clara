import { documentIndex, updateDocument } from "./document.ts"
export interface ToolCheckpointRecord {
	session_id: string
	job_ids: string[]
	created_at: number
	presented: boolean
	versions?: Record<string, number[]>
}
export function checkpointRecords(root: string): Record<string, ToolCheckpointRecord> {
	return Object.assign({}, ...documentIndex(root).map((chat) => chat.state?.checkpoints ?? {})) as Record<
		string,
		ToolCheckpointRecord
	>
}
export function readCheckpointRecord(id: string, root: string): ToolCheckpointRecord | null {
	if (!/^checkpoint:[a-f0-9]{64}$/.test(id)) throw new Error("Invalid checkpoint ID")
	return checkpointRecords(root)[id] ?? null
}
export function saveCheckpointRecord(id: string, record: ToolCheckpointRecord, root: string): void {
	if (
		!updateDocument(root, record.session_id, (chat) => {
			;((chat.state ??= {}).checkpoints ??= {})[id] = record
		})
	)
		throw new Error("Conversation not found")
}
export function removeCheckpointRecord(id: string, sessionId: string, root: string): void {
	updateDocument(root, sessionId, (chat) => {
		delete chat.state?.checkpoints?.[id]
	})
}
