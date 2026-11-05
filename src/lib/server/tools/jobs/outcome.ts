import type { ToolResult } from "../types"
import type { ExternalJob, ToolJob } from "./store"
import { jobPolicy } from "./runtime-policy"

export function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}
/** Preserve exact data and partial success; never replace a provider result with an error prefix. */
export function normalizeOutcome(raw: string | ToolResult): ToolResult {
	return jobPolicy("normalize", raw)
}

export interface JobOutcome {
	result: ToolResult
	external: ExternalJob[]
}
export function jobOutcome(job: ToolJob, raw: string | ToolResult): JobOutcome {
	return jobPolicy("outcome", { job: { id: job.id, name: job.name }, raw })
}
