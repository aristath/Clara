import { runWithUserContext } from "../core/users"
import { getChatRun } from "../chat/run-state"
import { queuedRecords } from "../chat/queue-store"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { terminalJobStatuses } from "../tools/jobs/store"
import { currentAutonomySessionId } from "./sessions"
import type { AutonomyScope, AutonomySchedule } from "./schedule"

/** Normal chat/job recovery owns unfinished work; scheduling only observes it. */
export function cycleCompletedAt(scope: AutonomyScope, cycle: NonNullable<AutonomySchedule["cycle"]>): number | null {
	return runWithUserContext(scope.userId, () => {
		const sessionId = currentAutonomySessionId(scope.kind, scope.userId, undefined, scope.topic)
		if (getChatRun(null, sessionId)?.status === "running") return null
		if (queuedRecords().some((row) => row.session_id === sessionId && ["queued", "running"].includes(row.status)))
			return null
		const store = getToolJobStore()
		const jobs = store.sessionJobs(sessionId).filter((job) => job.createdAt >= cycle.startedAt)
		if (
			jobs.some(
				(job) =>
					!terminalJobStatuses.includes(job.status) ||
					(job.deliveredAt === null && job.status !== "cancelled") ||
					["queued", "running"].includes(store.files.get(job.id)?.event?.status ?? ""),
			)
		)
			return null
		// Anchor rest when the last pending action and continuation have settled.
		// Completed jobs have no retained timestamp; the schedule owns this transition.
		return Date.now()
	})
}
