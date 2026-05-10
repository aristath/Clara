import type {
	ScheduledTask,
	ScheduledTaskRow,
	ScheduledTaskState,
	ScheduledTaskStateRow,
	TaskRun,
	TaskRunEvent,
	TaskRunEventRow,
	TaskRunRow,
	TaskRunStep,
	TaskRunStepRow,
	ProactiveAction,
	ProactiveActionRow,
	WorkingMemory,
	WorkingMemoryRow,
	WorkItem,
	WorkItemRow,
} from './types'

export function encodeJson(value: unknown): string {
	return JSON.stringify(value ?? null)
}

export function decodeJson<T = unknown>(value: string): T {
	return JSON.parse(value) as T
}

export function mapScheduledTask(row: ScheduledTaskRow): ScheduledTask {
	return {
		id: row.id,
		taskId: row.task_id,
		runAsUserId: row.run_as_user_id,
		trigger: decodeJson(row.trigger_json),
		policy: decodeJson(row.policy_json),
		enabled: row.enabled === 1,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

export function mapScheduledTaskState(row: ScheduledTaskStateRow): ScheduledTaskState {
	return {
		scheduleId: row.schedule_id,
		status: row.status,
		lastStartedAt: row.last_started_at,
		lastFinishedAt: row.last_finished_at,
		lastSuccessAt: row.last_success_at,
		nextEligibleAt: row.next_eligible_at,
		consecutiveFailures: row.consecutive_failures,
		lastError: row.last_error,
		updatedAt: row.updated_at,
	}
}

export function mapWorkItem(row: WorkItemRow): WorkItem {
	return {
		id: row.id,
		scheduleId: row.schedule_id,
		taskId: row.task_id,
		runAsUserId: row.run_as_user_id,
		title: row.title,
		inputs: decodeJson<Record<string, string>>(row.inputs_json || '{}'),
		dedupeKey: row.dedupe_key,
		priority: row.priority,
		runMode: row.run_mode ?? 'balanced',
		status: row.status,
		eligibleAt: row.eligible_at,
		claimedAt: row.claimed_at,
		startedAt: row.started_at,
		finishedAt: row.finished_at,
		error: row.error,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

export function mapTaskRun(row: TaskRunRow): TaskRun {
	return {
		id: row.id,
		taskId: row.task_id,
		taskHash: row.task_hash,
		mode: row.mode,
		triggeringUserId: row.triggering_user_id,
		runAsUserId: row.run_as_user_id,
		title: row.title,
		status: row.status,
		currentStepId: row.current_step_id,
		inputs: decodeJson<Record<string, string>>(row.inputs_json || '{}'),
		outputArtifacts: decodeJson<unknown[]>(row.output_artifacts_json || '[]'),
		error: row.error,
		workItemId: row.work_item_id,
		createdAt: row.created_at,
		startedAt: row.started_at,
		completedAt: row.completed_at,
		updatedAt: row.updated_at,
	}
}

export function mapTaskRunStep(row: TaskRunStepRow): TaskRunStep {
	return {
		runId: row.run_id,
		stepId: row.step_id,
		stepType: row.step_type,
		status: row.status,
		inputArtifacts: decodeJson<unknown[]>(row.input_artifacts_json || '[]'),
		outputArtifacts: decodeJson<unknown[]>(row.output_artifacts_json || '[]'),
		timeoutSeconds: row.timeout_seconds,
		retryCount: row.retry_count,
		requiresLlm: row.requires_llm === 1,
		waitedForIdle: row.waited_for_idle === 1,
		resumePolicy: row.resume_policy,
		idempotencyKey: row.idempotency_key,
		error: row.error,
		startedAt: row.started_at,
		completedAt: row.completed_at,
		updatedAt: row.updated_at,
	}
}

export function mapTaskRunEvent(row: TaskRunEventRow): TaskRunEvent {
	return {
		id: row.id,
		runId: row.run_id,
		stepId: row.step_id,
		eventType: row.event_type,
		payload: decodeJson(row.payload_json),
		createdAt: row.created_at,
	}
}

export function mapWorkingMemory(row: WorkingMemoryRow): WorkingMemory {
	return {
		memoryId: row.memory_id,
		userId: row.user_id,
		status: row.status,
		eventAt: row.event_at,
		activeUntil: row.active_until,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

export function mapProactiveAction(row: ProactiveActionRow): ProactiveAction {
	return {
		id: row.id,
		userId: row.user_id,
		memoryId: row.memory_id,
		kind: row.kind,
		dueAt: row.due_at,
		status: row.status,
		payload: decodeJson(row.payload_json || '{}'),
		attempts: row.attempts,
		claimedAt: row.claimed_at,
		completedAt: row.completed_at,
		lastError: row.last_error,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}
