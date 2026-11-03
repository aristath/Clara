import type { ToolJob, ToolJobStore } from "../jobs/store"
import type { ToolResult } from "../types"
import { WorkflowStore } from "./store"
import { workflowErrors } from "./engine.ts"
import { currentUserId } from "../../core/users"
import { runningChatSessionIds } from "../../chat/run-state"
import policies from "../../../../../data/tools/execution.json"

/** Go owns durable decisions; Core activates the existing queue after publication. */
export class WorkflowCoordinator {
	readonly iterations: WorkflowStore
	constructor(
		readonly jobs: ToolJobStore,
		private wakeQueue?: (changed: boolean) => void,
	) {
		this.iterations = new WorkflowStore(jobs)
	}
	start(job: ToolJob): ToolResult {
		return this.jobs.files.request("workflowStart", job.id, workflowErrors())
	}
	async poll(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
		await Promise.resolve()
		signal.throwIfAborted()
		const plan = this.jobs.files.request<{ result: ToolResult | null; wake?: boolean; changed?: boolean }>(
			"workflowPlan",
			{
				id: job.id,
				running: runningChatSessionIds(),
				userId: currentUserId(),
				policies,
				errors: workflowErrors(),
			},
		)
		if (plan.wake) this.wakeQueue?.(plan.changed === true)
		return plan.result
	}
}
