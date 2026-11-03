import type { JobStatus, ToolJobStore } from "../jobs/store"
import type { ToolResult } from "../types"

export interface Iteration {
	index: number
	status: JobStatus
	childId: string | null
	sessionId: string | null
	queueId: number | null
	result: ToolResult | null
	updatedAt: number
}
/** Existing synchronous checkpoint interface over the native workflow owner. */
export class WorkflowStore {
	constructor(readonly jobs: ToolJobStore) {}
	private request<T>(command: string, id: string, fields: Record<string, unknown> = {}): T {
		return this.jobs.files.request("workflowStore", { command, id, ...fields })
	}
	count(jobId: string): number {
		return this.request("count", jobId)
	}
	getResult(jobId: string, index: number): ToolResult | null {
		return this.request("getResult", jobId, { index })
	}
	list(jobId: string, offset = 0, limit = -1): Iteration[] {
		return this.request("list", jobId, { offset, limit })
	}
	contextPage(jobId: string, offset: number, limit: number): Iteration[] {
		return this.request("contextPage", jobId, { offset, limit })
	}
}
