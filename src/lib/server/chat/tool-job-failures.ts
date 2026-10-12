import { existingToolJobExecutor } from "../tools/jobs/service"
import { getChatSession, chatSessionIsLocked } from "./sessions"
import { hasRunningChatRun, startPersistentChatRun } from "./runner"
import { getSessionsHandle } from "../core/user-db"
import type { ChatRun } from "./run-state"
import type OpenAI from "openai"
import { ToolJobStore } from "../tools/jobs/store"
import { currentUserId } from "../core/users"
import { checkpointMessage, createToolCheckpoint } from "./tool-checkpoints"
import { MODEL_RESULT_BYTES } from "../tools/result-context"
import { getSessionGoal, goalIsOpen } from "./goals"

/** A restart resumes accepted work from its ledger rather than replaying the user request. */
export function toolJobResumeMessages(
	ids: string[],
	sessionId: string,
	budget = MODEL_RESULT_BYTES,
): OpenAI.Chat.ChatCompletionMessageParam[] {
	if (!ids.length) return []
	const store = existingToolJobExecutor()?.store ?? new ToolJobStore(getSessionsHandle().db)
	const id = createToolCheckpoint(store.db, ids, sessionId, currentUserId())
	return [
		{
			role: "assistant",
			content: checkpointMessage(store.db, id, sessionId, budget),
		},
	]
}

/** Internal events have their own durable queue, never fake user transcript rows. */
export function hasToolJobFailures(sessionId: string): boolean {
	return !!sessionId && (existingToolJobExecutor()?.store.failures(sessionId).length ?? 0) > 0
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
	const events = store.claimFailures(run.sessionId, run.id, ids)
	if (!events.length) return { ids: [], messages: [] }
	const id = createToolCheckpoint(
		store.db,
		events.map((event) => event.jobId),
		run.sessionId,
		currentUserId(),
	)
	return {
		ids: events.map((e) => e.id),
		jobIds: events.map((e) => e.jobId),
		messages: [
			{
				role: "assistant",
				content: checkpointMessage(store.db, id, run.sessionId, budget),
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
	for (const sessionId of new Set(store.failures().map((e) => e.sessionId))) {
		if (hasRunningChatRun(sessionId)) continue
		// Goals own their wake-up: wait for their dependencies together and honor pause/block.
		const goal = getSessionGoal(sessionId)
		if (goal && goalIsOpen(goal)) continue
		const session = getChatSession(sessionId)
		if (!session || session.archived_at || chatSessionIsLocked(sessionId)) continue
		const waitingUser = getSessionsHandle()
			.db.prepare(
				"SELECT 1 FROM chat_message_queue WHERE session_id = ? AND status IN ('queued', 'running') LIMIT 1",
			)
			.get(sessionId)
		if (waitingUser) continue // The ordinary queued message will consume the event.
		const events = store.failures(sessionId).filter((event) => {
			const owner = store.db
				.prepare("SELECT json_extract(owner,'$.goalId') AS goal_id FROM tool_jobs WHERE id=?")
				.get(event.jobId) as { goal_id: string | null } | undefined
			if (!owner?.goal_id) return true
			// Closed goal events need no new model response; the canonical job remains inspectable.
			store.db.prepare("UPDATE tool_job_failures SET status='done' WHERE id=? AND status='queued'").run(event.id)
			return false
		})
		if (!events.length) continue
		const context = store.get(events[0].jobId)?.owner.continuation ?? {}
		const matching = events.filter(
			(event) => JSON.stringify(store.get(event.jobId)?.owner.continuation ?? {}) === JSON.stringify(context),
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
