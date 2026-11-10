import { runWithUserContext } from "../core/users"
import { getChatRun } from "../chat/run-state"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { currentAutonomySessionId } from "./sessions.test-support"
import type { AutonomyScope, AutonomySchedule } from "./schedule.test-support"

/** Core supplies live run observations; the existing Go owner checks queues and jobs. */
export function cycleCompletedAt(scope: AutonomyScope, cycle: NonNullable<AutonomySchedule["cycle"]>): number | null {
	return runWithUserContext(scope.userId, () => {
		const sessionId = currentAutonomySessionId(scope.kind, scope.userId, undefined, scope.topic)
		const files = getToolJobStore().files
		return files.request("autonomyComplete", {
			sessionId,
			runStatus: getChatRun(null, sessionId)?.status,
			startedAt: cycle.startedAt,
		})
	})
}
