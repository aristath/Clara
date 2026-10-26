import type { ToolPermissionProfileId } from "$lib/types/settings"
import type { ExecutionMode } from "../execution-policy"
import type { ToolResult } from "../types"

/** Internal work that remains pending until Clara consumes a delivered result. */
export const COMPLETION_NOTICE = "_continue_chat_after_tool_result"

export type JobStatus = "queued" | "running" | "pending" | "succeeded" | "failed" | "cancelled" | "unknown"
export const terminalJobStatuses: JobStatus[] = ["succeeded", "failed", "cancelled", "unknown"]
export interface JobOwner {
	inlineAction?: boolean
	userId: string
	parentJobId?: string
	parentIteration?: number
	sessionId?: string
	runId: string
	messageId?: number
	profile?: ToolPermissionProfileId
	workspace: string
	continuation?: { agentId?: string; skillId?: string; temperature?: number; maxTokens?: number }
}
export interface ExternalJob {
	kind: "himalaya" | "sentinel_run" | "sentinel_research" | "workflow" | "video" | "comic_strip"
	id: string
	metadata?: Record<string, unknown>
}
export interface ToolJob {
	id: string
	callId: string
	name: string
	args: Record<string, unknown>
	mode: ExecutionMode
	owner: JobOwner
	resources: string[]
	dependencies: string[]
	status: JobStatus
	result: ToolResult | null
	external: ExternalJob[]
	createdAt: number
	updatedAt: number
	deliveredAt: number | null
	cancelRequested?: boolean
}
/** Scheduling and ownership checks never need argument or result bodies. */
export type ToolJobMetadata = Omit<ToolJob, "args" | "result">

export interface FailureEvent {
	id: number
	jobId: string
	sessionId: string
	runId: string | null
	kind: "failure" | "resume"
}
export interface FailureRecord extends FailureEvent {
	status: "queued" | "running" | "done"
	createdAt: number
	attempts: number
	nextAttemptAt: number
}
export interface JobSummary {
	argumentsPreview: string
	outcomePreview: string | null
	ok: boolean | null
	filename: string | null
	path: string | null
	assetIds: string[]
	artifacts: { id?: string; path?: string; url?: string }[]
	comic?: {
		phase?: string
		current_scene?: string
		total_scenes: number
		accepted_scenes: number
		failure_reason: string | null
	}
}
export interface JobRecord extends ToolJobMetadata {
	archived?: boolean
	input_ref?: { part: string; source: string; revision: number }
	result_ref?: { part: string; source: string; fields: Record<string, [number, number]> }
	revision: number
	order: number
	callKey: string
	resultRevision: number | null
	summary: JobSummary
	event: FailureRecord | null
	callOutcomeIds?: string[]
	comicTimestamps?: { createdAt: number; updatedAt: number }
}
