import type { ToolJobStore, ToolJob, JobStatus } from "../jobs/store"
import type { ToolResult } from "../types"
import { currentUserId } from "../../core/users"
import { runningChatSessionIds } from "../../chat/run-state"
import { WorkflowStore } from "./store"
import { workflowErrors } from "./engine"
import policies from "../../../../../data/tools/execution.json"

/** Exercise the real native workflow transitions with controlled live observations. */
export function nativeWorkflowFixture(jobs: ToolJobStore, wake?: (changed: boolean) => void) {
	return {
		iterations: new WorkflowStore(jobs),
		start: (job: ToolJob): ToolResult => jobs.files.request("workflowStart", job.id, workflowErrors()),
		async poll(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
			await Promise.resolve()
			signal.throwIfAborted()
			const plan = jobs.files.request<{ result: ToolResult | null; wake?: boolean; changed?: boolean }>(
				"workflowPlan",
				{
					id: job.id,
					running: runningChatSessionIds(),
					userId: currentUserId(),
					policies,
					errors: workflowErrors(),
				},
			)
			if (plan.wake) wake?.(plan.changed === true)
			return plan.result
		},
	}
}

/** Canonical saved state at an interruption boundary; never executes a workflow. */
export function fixtureIteration(
	jobs: ToolJobStore,
	id: string,
	index: number,
	status: JobStatus = "queued",
	result: ToolResult | null = null,
) {
	const preview =
		result && JSON.stringify(result).length > 512
			? {
					ok: result.ok,
					text: result.text.slice(0, 64),
					data: { output_omitted: true, result_id: `loop:${id}:${index}:result` },
				}
			: result
	const meta = jobs.readCheckpoint<Record<string, unknown>>(id, `iterations/${index}/meta.json`)
	const row = {
		index,
		status,
		childId: null,
		sessionId: null,
		queueId: null,
		...meta,
		hasResult: result !== null,
		resultPreview: preview,
		updatedAt: Date.now(),
	}
	row.status = status
	jobs.saveCheckpoint(id, {
		[`iterations/${index}/meta.json`]: row,
		...(result ? { [`iterations/${index}/result.json`]: result } : {}),
	})
}
