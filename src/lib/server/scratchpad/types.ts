export type ScratchpadWriteMode = "overwrite" | "append"
export type QueueStatus = "pending" | "claimed" | "done" | "failed"
export type QueueCompleteStatus = "pending" | "done" | "failed"

export interface ScratchpadQueueEntry {
	id: string
	status: QueueStatus
	item: unknown
	attempts: number
	created_at: string
	updated_at: string
	claim_id?: string
	claimed_at?: string
	lease_until?: string
	completed_at?: string
	result?: unknown
	error?: string
}

export interface ScratchpadQueueClaim {
	id: string
	claim_id: string
	item: unknown
	attempts: number
	lease_until: string
}
