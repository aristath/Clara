import { conversationQuery } from "../../chat/conversation-engine.ts"
import type { ToolResult } from "../types"
import type { ExternalJob, ToolJob, JobStatus } from "./store"
import { workflowNames } from "../workflows/spec"

export function resultJobStatus(
	result: ToolResult,
	cancelRequested: boolean,
): Extract<JobStatus, "succeeded" | "failed" | "cancelled" | "unknown"> {
	return conversationQuery({ op: "job-status", result, cancelRequested })
}

export function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}
/** Preserve exact data and partial success; never replace a provider result with an error prefix. */
export function normalizeOutcome(raw: string | ToolResult): ToolResult {
	let result: ToolResult
	if (typeof raw === "string") {
		let data: Record<string, unknown> | null = null
		try {
			data = object(JSON.parse(raw))
		} catch {
			/* plain text */
		}
		result = { ok: !raw.startsWith("Error:"), text: raw, ...(data ? { data } : {}) }
	} else result = raw
	if (!result.ok) return result
	const payload = result.data
	if (payload) {
		const failedItems =
			Array.isArray(payload.results) &&
			payload.results.some((r) => object(r)?.success === false || object(r)?.ok === false)
		if (payload.ok === false || payload.success === false || typeof payload.error === "string" || failedItems) {
			return { ...result, ok: false, text: result.text, data: { ...result.data, partialOutcome: true } }
		}
	}
	return result
}

export function externalJobs(job: ToolJob, result: ToolResult): ExternalJob[] {
	const data = result.data
	if (["generate_video", "generate_clara_animation"].includes(job.name) && typeof data?.video_job_id === "string")
		return [{ kind: "video", id: data.video_job_id }]
	if (workflowNames.has(job.name) && data?.workflow_id === job.id) return [{ kind: "workflow", id: job.id }]
	if (job.name === "mcp__sentinel__ai_research_run" && typeof data?.request_id === "string")
		return [{ kind: "sentinel_run", id: data.request_id }]
	if (job.name === "mcp__sentinel__task_runs_enqueue") {
		const items = Array.isArray(data?.items) ? data.items : [data?.item]
		return items.flatMap((item) =>
			typeof object(item)?.id === "string"
				? [{ kind: "sentinel_run" as const, id: String(object(item)!.id) }]
				: [],
		)
	}
	return []
}
