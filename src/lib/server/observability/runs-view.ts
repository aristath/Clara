type RunViewKind = "chat" | "playbook"
export type RunViewStatus = "running" | "done" | "error" | "cancelled" | "interrupted"

export interface RunViewRecord {
	id: string
	kind: RunViewKind
	title: string
	refId: string | null
	status: RunViewStatus
	summary: string | null
	error: string | null
	createdAt: number
	updatedAt: number
}

export interface RunViewEvent {
	id: number
	runId: string
	eventType: string
	payload: unknown
	createdAt: number
}
