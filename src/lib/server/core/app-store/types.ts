import type { PlaybookInputs } from "@clara/shared"
export type WorkQueueStatus = "queued" | "claimed" | "running" | "done" | "error" | "cancelled"
export type PlaybookRunMode = "manual" | "scheduled" | "queued"
export type PlaybookRunStatus = "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled" | "interrupted"
export type PlaybookRunStepStatus =
	| "pending"
	| "running"
	| "waiting"
	| "succeeded"
	| "failed"
	| "skipped"
	| "cancelled"
	| "interrupted"
export type PlaybookRunStepResumePolicy = "auto" | "idempotent" | "non_resumable"

export interface WorkItemInput {
	id?: string
	scheduleId: string
	playbookId: string
	runAsUserId: string
	title?: string | null
	inputs?: PlaybookInputs
	dedupeKey?: string | null
	priority?: number
	eligibleAt?: number
	reasoningEffort?: string | null
}

export interface WorkItemCompletion {
	id: string
	scheduleId: string
}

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

export interface PlaybookRunInput {
	id?: string
	playbookId: string
	reasoningEffort?: string | null
	playbookHash?: string | null
	mode: PlaybookRunMode
	triggeringUserId?: string | null
	runAsUserId: string
	title?: string | null
	status?: PlaybookRunStatus
	inputs?: PlaybookInputs
	workItemId?: string | null
}

export interface PlaybookRunPatch {
	status?: PlaybookRunStatus
	title?: string | null
	reasoningEffort?: string | null
	playbookHash?: string | null
	currentStepId?: string | null
	startedAt?: number | null
	completedAt?: number | null
	outputArtifacts?: unknown[]
	error?: string | null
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

export interface PlaybookRunStepInput {
	runId: string
	stepId: string
	stepType: string
	status?: PlaybookRunStepStatus
	inputArtifacts?: unknown[]
	outputArtifacts?: unknown[]
	timeoutSeconds?: number | null
	retryCount?: number
	requiresLlm?: boolean
	waitedForIdle?: boolean
	resumePolicy?: PlaybookRunStepResumePolicy
	idempotencyKey?: string | null
	error?: string | null
	startedAt?: number | null
	completedAt?: number | null
}

export interface PlaybookRunStep {
	runId: string
	stepId: string
	stepType: string
	status: PlaybookRunStepStatus
	inputArtifacts: unknown[]
	outputArtifacts: unknown[]
	timeoutSeconds: number | null
	retryCount: number
	requiresLlm: boolean
	waitedForIdle: boolean
	resumePolicy: PlaybookRunStepResumePolicy
	idempotencyKey: string | null
	error: string | null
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

export interface WorkItemRow {
	id: string
	schedule_id: string
	playbook_id: string
	run_as_user_id: string
	title: string | null
	inputs_json: string
	dedupe_key: string | null
	priority: number
	reasoning_effort: string | null
	status: WorkQueueStatus
	eligible_at: number
	claimed_at: number | null
	started_at: number | null
	finished_at: number | null
	error: string | null
	created_at: number
	updated_at: number
}

export interface PlaybookRunRow {
	id: string
	playbook_id: string
	reasoning_effort: string | null
	playbook_hash: string | null
	mode: PlaybookRunMode
	triggering_user_id: string | null
	run_as_user_id: string
	title: string | null
	status: PlaybookRunStatus
	current_step_id: string | null
	inputs_json: string
	output_artifacts_json: string
	error: string | null
	work_item_id: string | null
	created_at: number
	started_at: number | null
	completed_at: number | null
	updated_at: number
}

export interface PlaybookRunStepRow {
	run_id: string
	step_id: string
	step_type: string
	status: PlaybookRunStepStatus
	input_artifacts_json: string
	output_artifacts_json: string
	timeout_seconds: number | null
	retry_count: number
	requires_llm: number
	waited_for_idle: number
	resume_policy: PlaybookRunStepResumePolicy
	idempotency_key: string | null
	error: string | null
	started_at: number | null
	completed_at: number | null
	updated_at: number
}

export interface PlaybookRunEventRow {
	id: number
	run_id: string
	step_id: string | null
	event_type: string
	payload_json: string
	created_at: number
}
