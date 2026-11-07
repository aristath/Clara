import { getToolJobStore } from "../tools/jobs/runtime-store"
import type { ChatRun } from "./run-state"
import type OpenAI from "openai"
import { toolResultQuery } from "./tool-results-engine"
import { MODEL_RESULT_BYTES } from "../tools/result-context"
import { domainQueryAsync } from "../core/domain-client"
import { JobStorageError } from "../tools/jobs/records"

/** Data-only access to native exact-run cancellation and canonical recovery policy. */
async function activeFailures(sessionId?: string, ids?: number[]) {
	const reply = await domainQueryAsync<{ id: number; jobId: string; sessionId: string }[]>({
		domain: "result-recovery",
		op: "events",
		sessionId,
		ids,
	})
	if (reply.error) throw reply.storage ? new JobStorageError(reply.error) : new Error(reply.error)
	return reply.result
}

/** A restart resumes accepted work from its ledger rather than replaying the user request. */
export function toolJobResumeMessages(
	ids: string[],
	sessionId: string,
	budget = MODEL_RESULT_BYTES,
): OpenAI.Chat.ChatCompletionMessageParam[] {
	if (!ids.length) return []
	const store = getToolJobStore()
	return [
		{
			role: "system",
			name: "clara_runtime",
			content: toolResultQuery<string>("checkpoint-resume", { ids, sessionId, budget }, store),
		},
	]
}

/** Internal events have their own durable queue, never fake user transcript rows. */
export async function hasToolJobFailures(sessionId: string): Promise<boolean> {
	return !!sessionId && (await activeFailures(sessionId)).length > 0
}
export async function takeToolJobFailures(
	run: ChatRun,
	ids?: number[],
	budget = MODEL_RESULT_BYTES,
): Promise<{
	ids: number[]
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	jobIds?: string[]
}> {
	if (!run.sessionId) return { ids: [], messages: [] }
	const available = await activeFailures(run.sessionId, ids)
	return toolResultQuery(
		"failure-context",
		{
			sessionId: run.sessionId,
			runId: run.id,
			ids: available.map((event) => event.id),
			budget,
		},
		getToolJobStore(),
	)
}

export function acknowledgeToolJobFailures(ids: number[], runId: string): void {
	getToolJobStore().ackFailures(ids, runId)
}
export function releaseToolJobFailures(runId: string): void {
	getToolJobStore().releaseFailures(runId)
}

/** Eligibility and grouping are native; the existing dispatcher receives data only. */
export async function dispatchToolFailures(): Promise<void> {
	const reply = await domainQueryAsync<null>({ domain: "result-recovery", op: "dispatch" })
	if (reply.error) throw reply.storage ? new JobStorageError(reply.error) : new Error(reply.error)
}
