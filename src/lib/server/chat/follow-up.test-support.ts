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

import { chatStore } from "./file-store"
import { sessionIsLocked } from "./privacy"
import { getChatRun } from "./run-state"
import { startPersistentChatRun } from "./runner"
import { getToolJobStore } from "../tools/jobs/runtime-store"

function locked(sessionId?: string): boolean {
	const session = sessionId ? chatStore().session(sessionId) : null
	return session ? sessionIsLocked(session) : false
}
export function followUpSeconds(value: unknown): number {
	return conversationStateQuery("follow-up", { command: "seconds", value })
}
export function requestFollowUp(sessionId: string, messageId: number, invocationId: string, seconds: unknown): number {
	const run = getChatRun(null, sessionId)
	return conversationStateQuery("follow-up", {
		command: "request",
		directory: chatStore().directory,
		id: sessionId,
		messageId,
		invocationId,
		seconds,
		locked: locked(sessionId),
		run: run
			? {
					id: run.id,
					status: run.status,
					aborted: run.abort.signal.aborted,
					assistantMessageId: run.assistantMessageId,
					createdAt: run.createdAt,
				}
			: null,
	})
}
/** Test driver for native plans and captured request bodies; it owns no timer or policy. */
export async function collectFollowUpPlans(): Promise<number> {
	const candidates = followUpCandidates(chatStore().directory)
	for (const failure of candidates.errors) console.error("Follow-up deferred", failure.id, failure.error)
	let delay = 1000
	for (const sessionId of candidates.ids) {
		try {
			const plan = getToolJobStore().files.request<{
				delay: number
				run?: { body: Parameters<typeof startPersistentChatRun>[0]; runId: string }
			}>("followUpPlan", { sessionId, locked: locked(sessionId), runStatus: getChatRun(null, sessionId)?.status })
			delay = Math.min(delay, plan.delay)
			if (plan.run) {
				const { completion } = await startPersistentChatRun(plan.run.body, plan.run.runId)
				void completion.catch((error) => console.error("Follow-up generation failed:", error))
			}
		} catch (error) {
			console.error("Follow-up deferred", sessionId, error)
		}
	}
	return delay
}
