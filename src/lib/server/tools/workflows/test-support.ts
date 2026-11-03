import type { ToolJobStore, JobStatus } from "../jobs/store"
import type { ToolResult } from "../types"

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
