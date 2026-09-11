export type RunViewStatus = "running" | "done" | "error" | "cancelled" | "interrupted"

export interface RunViewRecord {
	id: string
	kind: "chat"
	title: string
	refId: string | null
	status: RunViewStatus
	summary: string | null
	error: string | null
	createdAt: number
	updatedAt: number
}
