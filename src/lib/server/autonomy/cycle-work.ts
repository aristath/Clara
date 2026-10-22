import { runWithUserContext } from "../core/users"
import { getChatRun } from "../chat/run-state"
import { queuedRecords } from "../chat/queue-store"
import { allChatRunRecords } from "../observability/chat-run-history"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { terminalJobStatuses } from "../tools/jobs/store"
import { currentAutonomySessionId } from "./sessions"
import type { AutonomyScope, AutonomySchedule } from "./schedule"

/** Normal chat/job recovery owns unfinished work; scheduling only observes it. */
export function cycleCompletedAt(scope: AutonomyScope, cycle: NonNullable<AutonomySchedule["cycle"]>): number | null {
	return runWithUserContext(scope.userId, () => {
		const sessionId = currentAutonomySessionId(scope.kind, scope.userId)
		if (getChatRun(null, sessionId)?.status === "running") return null
		if (queuedRecords().some((row) => row.session_id === sessionId && ["queued", "running"].includes(row.status)))
			return null
		const store = getToolJobStore()
		const jobs = store.sessionJobs(sessionId).filter((job) => job.createdAt >= cycle.startedAt)
		if (
			jobs.some(
				(job) =>
					!terminalJobStatuses.includes(job.status) ||
					(job.mode === "async" && job.deliveredAt === null && job.status !== "cancelled") ||
					["queued", "running"].includes(store.files.get(job.id)?.event?.status ?? ""),
			)
		)
			return null
		const runs = allChatRunRecords().filter((run) => run.refId === sessionId && run.createdAt >= cycle.startedAt)
		// A stale running record with no live run, queue, or job follows ordinary interrupted-run recovery.
		if (!runs.length || runs.some((run) => run.status === "running")) return Date.now()
		return Math.max(cycle.startedAt, ...runs.map((run) => run.updatedAt), ...jobs.map((job) => job.updatedAt))
	})
}
