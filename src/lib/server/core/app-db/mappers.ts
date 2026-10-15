import type { PlaybookInputs } from "@clara/shared"
import type {
	PlaybookRun,
	PlaybookRunEvent,
	PlaybookRunEventRow,
	PlaybookRunRow,
	PlaybookRunStep,
	PlaybookRunStepRow,
	WorkItem,
	WorkItemRow,
} from "./types"

export function encodeJson(value: unknown): string {
	return JSON.stringify(value ?? null)
}

export function decodeJson<T = unknown>(value: string): T {
	return JSON.parse(value) as T
}

export function mapWorkItem(row: WorkItemRow): WorkItem {
	return {
		id: row.id,
		scheduleId: row.schedule_id,
		playbookId: row.playbook_id,
		runAsUserId: row.run_as_user_id,
		title: row.title,
		inputs: decodeJson<PlaybookInputs>(row.inputs_json || "{}"),
		dedupeKey: row.dedupe_key,
		priority: row.priority,
		reasoningEffort: row.reasoning_effort ?? null,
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

export function mapPlaybookRun(row: PlaybookRunRow): PlaybookRun {
	return {
		id: row.id,
		playbookId: row.playbook_id,
		playbookHash: row.playbook_hash,
		reasoningEffort: row.reasoning_effort ?? null,
		mode: row.mode,
		triggeringUserId: row.triggering_user_id,
		runAsUserId: row.run_as_user_id,
		title: row.title,
		status: row.status,
		currentStepId: row.current_step_id,
		inputs: decodeJson<PlaybookInputs>(row.inputs_json || "{}"),
		outputArtifacts: decodeJson<unknown[]>(row.output_artifacts_json || "[]"),
		error: row.error,
		workItemId: row.work_item_id,
		createdAt: row.created_at,
		startedAt: row.started_at,
		completedAt: row.completed_at,
		updatedAt: row.updated_at,
	}
}

export function mapPlaybookRunStep(row: PlaybookRunStepRow): PlaybookRunStep {
	return {
		runId: row.run_id,
		stepId: row.step_id,
		stepType: row.step_type,
		status: row.status,
		inputArtifacts: decodeJson<unknown[]>(row.input_artifacts_json || "[]"),
		outputArtifacts: decodeJson<unknown[]>(row.output_artifacts_json || "[]"),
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

export function mapPlaybookRunEvent(row: PlaybookRunEventRow): PlaybookRunEvent {
	return {
		id: row.id,
		runId: row.run_id,
		stepId: row.step_id,
		eventType: row.event_type,
		payload: decodeJson(row.payload_json),
		createdAt: row.created_at,
	}
}
