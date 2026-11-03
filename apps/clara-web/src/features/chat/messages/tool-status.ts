import type { ToolCallPart, ToolResultPart } from "@clara/shared"

export function toolCallStatus(
	call: ToolCallPart,
	results: ReadonlyMap<string, ToolResultPart>,
	streaming: boolean,
): string | undefined {
	const result = results.get(call.id)
	if (!result) return streaming ? "running" : "pending"
	if (result.result.startsWith("Tool job accepted.")) {
		const jobId = /"job_id"\s*:\s*"([^"]+)"/.exec(result.result)?.[1]
		const completed = jobId ? results.get(`job-result:${jobId}`) : undefined
		if (!completed) return "background pending"
		if (completed.result.startsWith(`Background job ${jobId} cancelled.`)) return "cancelled"
		return completed.isError ? "failed" : "completed"
	}
	return result.isError ? "failed" : "completed"
}
