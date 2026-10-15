import { JobStorageError } from "../jobs/records"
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
interface IterationMetadata extends Omit<Iteration, "result"> {
	resultPreview: ToolResult | null
	hasResult: boolean
}
export class WorkflowStore {
	constructor(readonly jobs: ToolJobStore) {}
	count(jobId: string): number {
		return this.jobs.files.iterationIds(jobId).length
	}
	private getMetadata(jobId: string, index: number): IterationMetadata | null {
		const row = this.jobs.readCheckpoint<IterationMetadata>(jobId, `iterations/${index}/meta.json`)
		if (
			row &&
			(row.index !== index ||
				!["queued", "running", "pending", "succeeded", "failed", "cancelled", "unknown"].includes(row.status))
		)
			throw new JobStorageError("Invalid workflow checkpoint")
		return row
	}
	getResult(jobId: string, index: number): ToolResult | null {
		return this.jobs.readCheckpoint<ToolResult>(jobId, `iterations/${index}/result.json`)
	}
	private page(jobId: string, offset: number, limit: number): number[] {
		const ids = this.jobs.files.iterationIds(jobId)
		return ids.slice(offset, limit < 0 ? undefined : offset + limit)
	}
	list(jobId: string, offset = 0, limit = -1): Iteration[] {
		return this.page(jobId, offset, limit).map((index) => {
			const row = this.getMetadata(jobId, index)
			if (!row) throw new JobStorageError("Workflow checkpoint unavailable")
			const { resultPreview: _preview, hasResult, ...meta } = row
			const result = hasResult ? this.getResult(jobId, index) : null
			if (hasResult && !result) throw new JobStorageError("Workflow result unavailable")
			return { ...meta, result }
		})
	}
	contextPage(jobId: string, offset: number, limit: number): Iteration[] {
		return this.page(jobId, offset, limit).map((index) => {
			const row = this.getMetadata(jobId, index)
			if (!row) throw new JobStorageError("Workflow checkpoint unavailable")
			const { resultPreview, hasResult: _hasResult, ...meta } = row
			return { ...meta, result: resultPreview }
		})
	}
	ensure(jobId: string, index: number): void {
		if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid workflow iteration")
		if (this.getMetadata(jobId, index)) return
		this.jobs.saveCheckpoint(jobId, {
			[`iterations/${index}/meta.json`]: {
				index,
				status: "queued",
				childId: null,
				sessionId: null,
				queueId: null,
				hasResult: false,
				resultPreview: null,
				updatedAt: Date.now(),
			},
		})
	}
	link(jobId: string, index: number, link: { childId?: string; sessionId?: string; queueId?: number }): void {
		const row = this.getMetadata(jobId, index)
		if (row?.status !== "queued") return
		this.jobs.saveCheckpoint(jobId, {
			[`iterations/${index}/meta.json`]: {
				...row,
				status: "running",
				childId: link.childId ?? null,
				sessionId: link.sessionId ?? null,
				queueId: link.queueId ?? null,
				updatedAt: Date.now(),
			},
		})
	}
	finish(jobId: string, index: number, status: JobStatus, result: ToolResult): void {
		const row = this.getMetadata(jobId, index)
		if (!row || !["queued", "running"].includes(row.status)) return
		const preview =
			JSON.stringify(result).length > 512
				? {
						ok: result.ok,
						text: result.text.slice(0, 64),
						data: { output_omitted: true, result_id: `loop:${jobId}:${index}:result` },
					}
				: result
		this.jobs.saveCheckpoint(jobId, {
			[`iterations/${index}/meta.json`]: {
				...row,
				status,
				updatedAt: Date.now(),
				hasResult: true,
				resultPreview: preview,
			},
			[`iterations/${index}/result.json`]: result,
		})
	}
}
