import { queuedRecords } from "./queue-store"
import { existingToolJobExecutor } from "../tools/jobs/service"
import { getChatSession, chatSessionIsLocked } from "./sessions"
import { hasRunningChatRun, startPersistentChatRun } from "./runner"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import type { ChatRun } from "./run-state"
import type OpenAI from "openai"
import { currentUserId } from "../core/users"
import { checkpointMessage, createToolCheckpoint } from "./tool-checkpoints"
import { COMPLETION_NOTICE } from "../tools/jobs/store"
import { MODEL_RESULT_BYTES } from "../tools/result-context"
import { getChatRun } from "./run-state"
import { getChatRunRecord } from "../observability/chat-run-history"

/** Keep the result in the archive, but do not restart deliberately stopped work. */
function activeFailures(sessionId?: string) {
	const store = existingToolJobExecutor()?.store
	return (store?.failures(sessionId) ?? []).filter((event) => {
		const job = store!.getMetadata(event.jobId)
		const origin = job?.owner.runId
		if (
			origin &&
			(getChatRun(origin, event.sessionId)?.status === "cancelled" ||
				getChatRunRecord(origin, true)?.status === "cancelled")
		) {
			store!.dismissFailure(event.id)
			return false
		}
		return true
	})
}

/** A restart resumes accepted work from its ledger rather than replaying the user request. */
export function toolJobResumeMessages(
	ids: string[],
	sessionId: string,
	budget = MODEL_RESULT_BYTES,
): OpenAI.Chat.ChatCompletionMessageParam[] {
	if (!ids.length) return []
	const store = existingToolJobExecutor()?.store ?? getToolJobStore()
	const pending = ids.filter((id) => store.getMetadata(id) !== null)
	if (!pending.length) return []
	const id = createToolCheckpoint(store, pending, sessionId, currentUserId())
	return [
		{
			role: "system",
			name: "clara_runtime",
			content: checkpointMessage(store, id, sessionId, budget),
		},
	]
}

/** Internal events have their own durable queue, never fake user transcript rows. */
export function hasToolJobFailures(sessionId: string): boolean {
	return !!sessionId && activeFailures(sessionId).length > 0
}
export function takeToolJobFailures(
	run: ChatRun,
	ids?: number[],
	budget = MODEL_RESULT_BYTES,
): {
	ids: number[]
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	jobIds?: string[]
} {
	const store = existingToolJobExecutor()?.store
	if (!store || !run.sessionId) return { ids: [], messages: [] }
	const available = activeFailures(run.sessionId).filter((event) => !ids || ids.includes(event.id))
	const events = store.claimFailures(
		run.sessionId,
		run.id,
		available.map((event) => event.id),
	)
	if (!events.length) return { ids: [], messages: [] }
	const outcomes = events.map((event) => {
		const job = store.getMetadata(event.jobId)!
		const args = job.name === COMPLETION_NOTICE ? store.getArguments(job.id)! : null
		return {
			tool: args?.tool ?? job.name,
			status: args?.status ?? job.status,
			message: args?.message ?? store.getSummary(job.id)?.outcomePreview ?? "See the result in the conversation.",
			originating_message_id: job.owner.messageId ?? null,
		}
	})
	const text = JSON.stringify(outcomes)
	return {
		ids: events.map((event) => event.id),
		jobIds: [],
		messages: [
			{
				role: "system",
				name: "clara_runtime",
				content:
					"Background work has finished. Its outputs belong to the conversation and media library. Continue from the saved outputs.\n" +
					text.slice(0, Math.max(256, budget - 256)),
			},
		],
	}
}

export function acknowledgeToolJobFailures(ids: number[], runId: string): void {
	existingToolJobExecutor()?.store.ackFailures(ids, runId)
}
export function releaseToolJobFailures(runId: string): void {
	existingToolJobExecutor()?.store.releaseFailures(runId)
}

/** Idle conversations are resumed through the same single-run dispatcher. */
export function dispatchToolFailures(): void {
	const store = existingToolJobExecutor()?.store
	if (!store) return
	for (const sessionId of new Set(activeFailures().map((e) => e.sessionId))) {
		if (hasRunningChatRun(sessionId)) continue
		const session = getChatSession(sessionId)
		if (!session || session.archived_at || chatSessionIsLocked(sessionId)) continue
		const waitingUser = queuedRecords(sessionId).some(
			(row) => row.session_id === sessionId && ["queued", "running"].includes(row.status),
		)
		if (waitingUser) continue // The ordinary queued message will consume the event.
		const events = activeFailures(sessionId)
		if (!events.length) continue
		const context = store.getMetadata(events[0].jobId)?.owner.continuation ?? {}
		const matching = events.filter(
			(event) =>
				JSON.stringify(store.getMetadata(event.jobId)?.owner.continuation ?? {}) === JSON.stringify(context),
		)
		const { completion } = startPersistentChatRun({
			...context,
			sessionId,
			messages: [],
			toolFailureIds: matching.map((event) => event.id),
		})
		void completion.catch((error: unknown) => console.error("Tool failure continuation failed:", error))
	}
}
