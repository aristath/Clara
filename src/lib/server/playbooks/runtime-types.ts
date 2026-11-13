import type { PlaybookInputs } from "../../../../apps/clara-ui/src/browser/index.js"
export type WorkQueueStatus = "queued" | "claimed" | "running" | "done" | "error" | "cancelled"
export type PlaybookRunMode = "manual" | "scheduled" | "queued"
export type PlaybookRunStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted"

export interface WorkItem {
	id: string
	scheduleId: string
	playbookId: string
	runAsUserId: string
	title: string | null
	inputs: PlaybookInputs
	dedupeKey: string | null
	priority: number
	reasoningEffort: string | null
	status: WorkQueueStatus
	eligibleAt: number
	claimedAt: number | null
	startedAt: number | null
	finishedAt: number | null
	error: string | null
	createdAt: number
	updatedAt: number
}

export interface PlaybookRun {
	id: string
	playbookId: string
	reasoningEffort: string | null
	playbookHash: string | null
	mode: PlaybookRunMode
	triggeringUserId: string | null
	runAsUserId: string
	title: string | null
	status: PlaybookRunStatus
	currentStepId: string | null
	inputs: PlaybookInputs
	outputArtifacts: unknown[]
	error: string | null
	workItemId: string | null
	createdAt: number
	startedAt: number | null
	completedAt: number | null
	updatedAt: number
}

export interface PlaybookRunEvent {
	id: number
	runId: string
	stepId: string | null
	eventType: string
	payload: unknown
	createdAt: number
}
