import type { Database as DatabaseType } from "better-sqlite3"
import { encodeJson, mapScheduledTask, mapScheduledTaskState } from "./mappers.ts"
import type { AppStatements } from "./statements"
import type {
	ScheduledTask,
	ScheduledTaskInput,
	ScheduledTaskRow,
	ScheduledTaskState,
	ScheduledTaskStatePatch,
	ScheduledTaskStateRow,
} from "./types"

export function buildScheduledTasksStore(db: DatabaseType, stmts: AppStatements) {
	const upsertScheduledTaskTx = db.transaction((task: ScheduledTaskInput, now: number) => {
		const enabled = task.enabled === false ? 0 : 1
		stmts.upsertScheduledTask.run(
			task.id,
			task.taskId,
			task.runAsUserId,
			encodeJson(task.trigger),
			encodeJson(task.policy),
			enabled,
			now,
			now,
		)
		stmts.insertScheduledTaskState.run(task.id, enabled ? "idle" : "disabled", now)
		stmts.syncScheduledTaskEnabledState.run({ scheduleId: task.id, enabled, updatedAt: now })
	})

	function upsertScheduledTask(task: ScheduledTaskInput, now = Date.now()): void {
		upsertScheduledTaskTx(task, now)
	}

	function getScheduledTask(id: string): ScheduledTask | null {
		const row = stmts.getScheduledTask.get(id) as ScheduledTaskRow | undefined
		return row ? mapScheduledTask(row) : null
	}

	function listScheduledTasks(): ScheduledTask[] {
		return (stmts.listScheduledTasks.all() as ScheduledTaskRow[]).map(mapScheduledTask)
	}

	function setScheduledTaskEnabled(scheduleId: string, enabled: boolean, now = Date.now()): void {
		const enabledValue = enabled ? 1 : 0
		stmts.setScheduledTaskEnabled.run({ scheduleId, enabled: enabledValue, updatedAt: now })
		stmts.syncScheduledTaskEnabledState.run({ scheduleId, enabled: enabledValue, updatedAt: now })
	}

	function ensureScheduledTaskState(scheduleId: string, now = Date.now()): ScheduledTaskState {
		stmts.insertScheduledTaskState.run(scheduleId, "idle", now)
		const row = stmts.getScheduledTaskState.get(scheduleId) as ScheduledTaskStateRow | undefined
		if (!row) throw new Error(`Scheduled task state could not be created for "${scheduleId}"`)
		return mapScheduledTaskState(row)
	}

	function getScheduledTaskState(scheduleId: string): ScheduledTaskState | null {
		const row = stmts.getScheduledTaskState.get(scheduleId) as ScheduledTaskStateRow | undefined
		return row ? mapScheduledTaskState(row) : null
	}

	function updateScheduledTaskState(
		scheduleId: string,
		patch: ScheduledTaskStatePatch,
		now = Date.now(),
	): ScheduledTaskState | null {
		stmts.updateScheduledTaskState.run({
			scheduleId,
			status: patch.status ?? null,
			hasLastStartedAt: Object.hasOwn(patch, "lastStartedAt") ? 1 : 0,
			lastStartedAt: patch.lastStartedAt ?? null,
			hasLastFinishedAt: Object.hasOwn(patch, "lastFinishedAt") ? 1 : 0,
			lastFinishedAt: patch.lastFinishedAt ?? null,
			hasLastSuccessAt: Object.hasOwn(patch, "lastSuccessAt") ? 1 : 0,
			lastSuccessAt: patch.lastSuccessAt ?? null,
			hasNextEligibleAt: Object.hasOwn(patch, "nextEligibleAt") ? 1 : 0,
			nextEligibleAt: patch.nextEligibleAt ?? null,
			consecutiveFailures: patch.consecutiveFailures ?? null,
			hasLastError: Object.hasOwn(patch, "lastError") ? 1 : 0,
			lastError: patch.lastError ?? null,
			updatedAt: now,
		})
		return getScheduledTaskState(scheduleId)
	}

	return {
		upsertScheduledTask,
		getScheduledTask,
		listScheduledTasks,
		setScheduledTaskEnabled,
		ensureScheduledTaskState,
		getScheduledTaskState,
		updateScheduledTaskState,
	}
}
