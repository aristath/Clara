import type { Message, MessageContent } from "./types.ts"
import type { ChatContextSnapshot } from "./chat-context.ts"

export interface InspectedSession {
	id: string
	name: string
	kind: "thought" | "autonomy" | "worker"
	createdAt: number
	updatedAt: number
	archivedAt: number | null
	status: string
	pauseReason: string | null
	source: { status: "available" | "missing" | "inaccessible"; id?: string; name?: string; archived?: boolean } | null
}
export interface InspectedMessage extends Message {
	state: "streaming" | "final"
	kind?: "raw" | "summary"
	content: MessageContent
}
export interface InspectedRun {
	id: string
	status: string
	createdAt: number
	updatedAt: number
	error: string | null
	phase: string | null
	events: { eventType: string; createdAt: number; payload: unknown; source?: "saved" | "live" }[]
}
export interface InspectedJob {
	id: string
	name: string
	sessionId: string
	status: string
	mode: string
	createdAt: number
	updatedAt: number
	deliveredAt: number | null
	outcome: string | null
	eventStatus: string | null
}
export interface SubconsciousDetail {
	session: InspectedSession
	messages: InspectedMessage[]
	runs: InspectedRun[]
	jobs: InspectedJob[]
	children: InspectedSession[]
	queue: { id: number; status: string; runId: string | null; error: string | null }[]
	schedule: { nextWakeAt: number | null; completedAt: number | null; lastRestMinutes: number | null } | null
	contribution: { text: string; createdAt: number } | null
	results: { id: string; sizeBytes: number; expiresAt: number }[]
	warnings: string[]
}
export interface InspectedJobDetail {
	record: unknown
	job: InspectedJob
	arguments: unknown
	result: unknown
	resultAvailable: boolean
}
export interface InspectedContext {
	snapshot: ChatContextSnapshot | null
}
