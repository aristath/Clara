import type { AppHandle, ScheduledTaskState, ScheduledTaskStatePatch } from "../core/app-db"
import { taskStaleAfterSeconds } from "./scheduler-policy"

function nextStaleEligibility(
	app: AppHandle,
	scheduleId: string,
	status: "done" | "error" | "cancelled",
	failures: number,
	now: number,
): number | null {
	const task = app.getScheduledTask(scheduleId)
	const seconds = task ? taskStaleAfterSeconds(task) : 0
	if (seconds <= 0) return null
	if (status === "done" || status === "cancelled") return now + seconds * 1000
	const backoffMs = Math.min(60 * 60 * 1000, 60_000 * 2 ** Math.max(0, failures - 1))
	return now + backoffMs
}

function consecutiveFailures(app: AppHandle, scheduleId: string): number {
	const state = app.getScheduledTaskState(scheduleId) as ScheduledTaskState | null
	return state?.consecutiveFailures ?? 0
}

export function markScheduleFinished(
	app: AppHandle,
	scheduleId: string,
	status: "done" | "error" | "cancelled",
	error: string | null,
	now = Date.now(),
) {
	const failures = status === "error" ? consecutiveFailures(app, scheduleId) + 1 : status === "done" ? 0 : consecutiveFailures(app, scheduleId)
	const patch: ScheduledTaskStatePatch = {
		lastFinishedAt: now,
		consecutiveFailures: failures,
		lastError: error,
	}
	const active = app.getActiveWorkItemForSchedule(scheduleId)
	patch.status = active ? (active.status === "running" ? "running" : "queued") : "idle"
	if (status === "done") patch.lastSuccessAt = now
	const nextEligibleAt = nextStaleEligibility(app, scheduleId, status, failures, now)
	if (nextEligibleAt !== null) patch.nextEligibleAt = nextEligibleAt
	app.updateScheduledTaskState(scheduleId, patch, now)
}

export function recoverInterruptedRuntimeWork(app: AppHandle) {
	const recovered = app.recoverInterruptedWorkItems()
	const now = Date.now()
	for (const item of recovered) {
		app.updateScheduledTaskState(item.scheduleId, {
			status: "queued",
			lastError: "Process restarted before this task work finished; queued to resume",
		}, now)
	}
	app.recoverInterruptedTaskRuns(now)
}
