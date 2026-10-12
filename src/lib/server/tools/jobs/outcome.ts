import type { ToolResult } from "../types"
import type { ExternalJob, ToolJob, JobStatus } from "./store"
import { workflowNames } from "../workflows/spec"

export function resultJobStatus(
	result: ToolResult,
	cancelRequested: boolean,
): Extract<JobStatus, "succeeded" | "failed" | "cancelled" | "unknown"> {
	if (result.data?.outcomeUnknown) return "unknown"
	if (result.ok) return "succeeded"
	const cancelled = (value: unknown): boolean => {
		const item = object(value)
		return (
			item?.status === "cancelled" ||
			item?.status === "canceled" ||
			(item?.status === "denied" && item.completed_by === "core:tool_job_cancel")
		)
	}
	const outcomes = result.data?.outcomes
	const cancellation =
		result.data?.cancelled === true ||
		result.data?.reason === "cancelled" ||
		cancelled(result.data?.command) ||
		(Array.isArray(outcomes) &&
			outcomes.some(cancelled) &&
			outcomes.every(
				(item) =>
					cancelled(item) ||
					["executed", "done", "completed", "succeeded"].includes(String(object(item)?.status)),
			))
	return cancelRequested && cancellation ? "cancelled" : "failed"
}

export function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}
function failedMap(value: unknown): boolean {
	return !!object(value) && Object.keys(value as object).length > 0
}
/** Preserve exact data and partial success; never replace a provider result with an error prefix. */
export function normalizeOutcome(name: string, raw: string | ToolResult): ToolResult {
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
	const payload = name.startsWith("himalaya_") ? object(result.data?.output) : result.data
	if (payload) {
		const methodResponses = payload.methodResponses
		const failedMethods =
			Array.isArray(methodResponses) &&
			methodResponses.some(
				(r) =>
					Array.isArray(r) &&
					(r[0] === "error" ||
						["notCreated", "notUpdated", "notDestroyed"].some((key) => failedMap(object(r[1])?.[key]))),
			)
		const failedItems =
			Array.isArray(payload.results) &&
			payload.results.some((r) => object(r)?.success === false || object(r)?.ok === false)
		if (
			payload.ok === false ||
			payload.success === false ||
			typeof payload.error === "string" ||
			failedMethods ||
			failedItems ||
			["notCreated", "notUpdated", "notDestroyed"].some((key) => failedMap(payload[key]))
		) {
			return { ...result, ok: false, text: result.text, data: { ...result.data, partialOutcome: true } }
		}
	}
	return result
}

export function externalJobs(job: ToolJob, result: ToolResult): ExternalJob[] {
	const data = result.data
	if (job.name === "generate_comic_strip" && data?.comic_strip_id === job.id)
		return [{ kind: "comic_strip", id: job.id }]
	if (["generate_video", "generate_clara_animation"].includes(job.name) && typeof data?.video_job_id === "string")
		return [{ kind: "video", id: data.video_job_id }]
	if (workflowNames.has(job.name) && data?.workflow_id === job.id) return [{ kind: "workflow", id: job.id }]
	const command = object(data?.command)
	if (["phone_device_command_status", "phone_notification_command_status"].includes(job.name)) return []
	if (job.name === "phone_notification_action" && typeof command?.id === "string")
		return [{ kind: "phone_notification", id: command.id }]
	if (job.name.startsWith("phone_") && typeof command?.id === "string" && command.status !== "executed")
		return [{ kind: "phone", id: command.id }]
	if (
		job.name.startsWith("himalaya_") &&
		job.name !== "himalaya_configure" &&
		!["himalaya_process_status", "himalaya_process_input", "himalaya_process_cancel"].includes(job.name) &&
		data?.running === true &&
		typeof data.processId === "string"
	)
		return [{ kind: "himalaya", id: data.processId }]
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
