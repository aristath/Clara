export type ScheduledTaskStatus = 'idle' | 'queued' | 'running' | 'backoff' | 'disabled'
export type WorkQueueStatus = 'queued' | 'claimed' | 'running' | 'done' | 'error' | 'cancelled'
export type WorkItemRunMode = 'fast' | 'balanced' | 'deep'
export type TaskRunMode = 'manual' | 'scheduled' | 'queued'
export type TaskRunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export type TaskRunStepStatus = 'pending' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'skipped' | 'cancelled' | 'interrupted'
export type TaskRunStepResumePolicy = 'auto' | 'idempotent' | 'non_resumable'
export type WorkingMemoryStatus = 'active' | 'resolved' | 'expired'
export type ProactiveActionStatus = 'pending' | 'claimed' | 'done' | 'error' | 'cancelled'

export interface ScheduledTaskInput {
	id: string
	taskId: string
	runAsUserId: string
	trigger: unknown
	policy: unknown
	enabled?: boolean
}

export interface ScheduledTask {
	id: string
	taskId: string
	runAsUserId: string
	trigger: unknown
	policy: unknown
	enabled: boolean
	createdAt: number
	updatedAt: number
}

export interface ScheduledTaskState {
	scheduleId: string
	status: ScheduledTaskStatus
	lastStartedAt: number | null
	lastFinishedAt: number | null
	lastSuccessAt: number | null
	nextEligibleAt: number | null
	consecutiveFailures: number
	lastError: string | null
	updatedAt: number
}

export interface ScheduledTaskStatePatch {
	status?: ScheduledTaskStatus
	lastStartedAt?: number | null
	lastFinishedAt?: number | null
	lastSuccessAt?: number | null
	nextEligibleAt?: number | null
	consecutiveFailures?: number
	lastError?: string | null
}

export interface WorkItemInput {
	id?: string
	scheduleId: string
	taskId: string
	runAsUserId: string
	title?: string | null
	inputs?: Record<string, string>
	dedupeKey?: string | null
	priority?: number
	eligibleAt?: number
	runMode?: WorkItemRunMode
}

export interface WorkItemCompletion {
	id: string
	scheduleId: string
}

export interface WorkItem {
	id: string
	scheduleId: string
	taskId: string
	runAsUserId: string
	title: string | null
	inputs: Record<string, string>
	dedupeKey: string | null
	priority: number
	runMode: WorkItemRunMode
	status: WorkQueueStatus
	eligibleAt: number
	claimedAt: number | null
	startedAt: number | null
	finishedAt: number | null
	error: string | null
	createdAt: number
	updatedAt: number
}

export interface TaskRunInput {
	id?: string
	taskId: string
	taskHash?: string | null
	mode: TaskRunMode
	triggeringUserId?: string | null
	runAsUserId: string
	title?: string | null
	status?: TaskRunStatus
	inputs?: Record<string, string>
	workItemId?: string | null
}

export interface TaskRunPatch {
	status?: TaskRunStatus
	title?: string | null
	taskHash?: string | null
	currentStepId?: string | null
	startedAt?: number | null
	completedAt?: number | null
	outputArtifacts?: unknown[]
	error?: string | null
}

export interface TaskRun {
	id: string
	taskId: string
	taskHash: string | null
	mode: TaskRunMode
	triggeringUserId: string | null
	runAsUserId: string
	title: string | null
	status: TaskRunStatus
	currentStepId: string | null
	inputs: Record<string, string>
	outputArtifacts: unknown[]
	error: string | null
	workItemId: string | null
	createdAt: number
	startedAt: number | null
	completedAt: number | null
	updatedAt: number
}

export interface TaskRunStepInput {
	runId: string
	stepId: string
	stepType: string
	status?: TaskRunStepStatus
	inputArtifacts?: unknown[]
	outputArtifacts?: unknown[]
	timeoutSeconds?: number | null
	retryCount?: number
	requiresLlm?: boolean
	waitedForIdle?: boolean
	resumePolicy?: TaskRunStepResumePolicy
	idempotencyKey?: string | null
	error?: string | null
	startedAt?: number | null
	completedAt?: number | null
}

export interface TaskRunStep {
	runId: string
	stepId: string
	stepType: string
	status: TaskRunStepStatus
	inputArtifacts: unknown[]
	outputArtifacts: unknown[]
	timeoutSeconds: number | null
	retryCount: number
	requiresLlm: boolean
	waitedForIdle: boolean
	resumePolicy: TaskRunStepResumePolicy
	idempotencyKey: string | null
	error: string | null
	startedAt: number | null
	completedAt: number | null
	updatedAt: number
}

export interface TaskRunEvent {
	id: number
	runId: string
	stepId: string | null
	eventType: string
	payload: unknown
	createdAt: number
}

export interface WorkingMemoryInput {
	memoryId: string
	userId: string
	status?: WorkingMemoryStatus
	eventAt?: number | null
	activeUntil?: number | null
}

export interface WorkingMemoryPatch {
	status?: WorkingMemoryStatus
	eventAt?: number | null
	activeUntil?: number | null
}

export interface WorkingMemory {
	memoryId: string
	userId: string
	status: WorkingMemoryStatus
	eventAt: number | null
	activeUntil: number | null
	createdAt: number
	updatedAt: number
}

export interface ProactiveActionInput {
	id?: string
	userId: string
	memoryId?: string | null
	kind: string
	dueAt: number
	payload?: unknown
}

export interface ProactiveAction {
	id: string
	userId: string
	memoryId: string | null
	kind: string
	dueAt: number
	status: ProactiveActionStatus
	payload: unknown
	attempts: number
	claimedAt: number | null
	completedAt: number | null
	lastError: string | null
	createdAt: number
	updatedAt: number
}

export interface ScheduledTaskRow {
	id: string
	task_id: string
	run_as_user_id: string
	trigger_json: string
	policy_json: string
	enabled: number
	created_at: number
	updated_at: number
}

export interface ScheduledTaskStateRow {
	schedule_id: string
	status: ScheduledTaskStatus
	last_started_at: number | null
	last_finished_at: number | null
	last_success_at: number | null
	next_eligible_at: number | null
	consecutive_failures: number
	last_error: string | null
	updated_at: number
}

export interface WorkItemRow {
	id: string
	schedule_id: string
	task_id: string
	run_as_user_id: string
	title: string | null
	inputs_json: string
	dedupe_key: string | null
	priority: number
	run_mode: WorkItemRunMode
	status: WorkQueueStatus
	eligible_at: number
	claimed_at: number | null
	started_at: number | null
	finished_at: number | null
	error: string | null
	created_at: number
	updated_at: number
}

export interface TaskRunRow {
	id: string
	task_id: string
	task_hash: string | null
	mode: TaskRunMode
	triggering_user_id: string | null
	run_as_user_id: string
	title: string | null
	status: TaskRunStatus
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

export interface TaskRunStepRow {
	run_id: string
	step_id: string
	step_type: string
	status: TaskRunStepStatus
	input_artifacts_json: string
	output_artifacts_json: string
	timeout_seconds: number | null
	retry_count: number
	requires_llm: number
	waited_for_idle: number
	resume_policy: TaskRunStepResumePolicy
	idempotency_key: string | null
	error: string | null
	started_at: number | null
	completed_at: number | null
	updated_at: number
}

export interface TaskRunEventRow {
	id: number
	run_id: string
	step_id: string | null
	event_type: string
	payload_json: string
	created_at: number
}

export interface WorkingMemoryRow {
	memory_id: string
	user_id: string
	status: WorkingMemoryStatus
	event_at: number | null
	active_until: number | null
	created_at: number
	updated_at: number
}

export interface ProactiveActionRow {
	id: string
	user_id: string
	memory_id: string | null
	kind: string
	due_at: number
	status: ProactiveActionStatus
	payload_json: string
	attempts: number
	claimed_at: number | null
	completed_at: number | null
	last_error: string | null
	created_at: number
	updated_at: number
}
