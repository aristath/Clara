import { conversationStateQuery } from "./state-engine.ts"
import type { FileChatMessage } from "./markdown"

export interface FollowUp {
	sessionId: string
	sourceRunId: string
	sourceMessageId: number
	startedAt: number
	lastUserId: number
	requests: { id: string; seconds: number }[]
	dueAt: number | null
	sourceHash: string | null
	status: "pending" | "claimed" | "finished" | "cancelled"
	runId?: string
}

function query<T>(command: string, directory: string, fields: Record<string, unknown> = {}): T {
	return conversationStateQuery("follow-up", { command, directory, ...fields })
}
export function readFollowUp(directory: string, id: string): FollowUp | null {
	return query("read", directory, { id })
}
export function cancelFollowUp(directory: string, id: string): void {
	query("cancel", directory, { id })
}
export function followUpCandidates(directory: string): { ids: string[]; errors: { id: string; error: string }[] } {
	const result = query<{ ids: string[]; errors: { id: string; error: string }[] }>("pending", directory)
	result.ids.sort((a, b) => a.localeCompare(b))
	return result
}
export function followUpSourceHash(message: FileChatMessage): string {
	return conversationStateQuery("follow-up", { command: "hash", message })
}
