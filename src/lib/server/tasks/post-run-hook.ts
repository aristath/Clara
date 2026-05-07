import { getTask } from "./definitions"
import type { Settings } from "$lib/types/settings"
import { taskContentHash } from "./hash"
import { startRunLog } from "./logs"
import { pumpRun } from "./runner"
import { getAppHandle } from "../core/app-db"
import { currentUserId } from "../core/users"
import {
	acquireTaskRun,
	TaskAlreadyRunningError,
	taskAlreadyRunningMessage,
} from "../scheduling/run-guard"

/**
 * Run the configured post-run hook task with the trigger run id injected
 * as the `run_id` initial output. Errors are logged but never propagated.
 */
export async function fireHook(
	hookTaskId: string,
	triggerRunId: string,
	settings: Settings,
): Promise<void> {
	try {
		const hookTask = getTask(hookTaskId)
		if (!hookTask) return
		const hookLogger = startRunLog(hookTaskId, hookTask.name)
		let releaseTaskRun: (() => void) | null = null
		try {
			releaseTaskRun = acquireTaskRun(hookTask.id, {
				source: "hook",
				runId: hookLogger.runId,
				title: hookTask.name,
			})
		} catch (err) {
			if (err instanceof TaskAlreadyRunningError) {
				console.warn(`Post-run hook skipped: ${taskAlreadyRunningMessage(err.active)}`)
				return
			}
			throw err
		}
		try {
			getAppHandle().createTaskRun({
				id: hookLogger.runId,
				taskId: hookTask.id,
				taskHash: taskContentHash(hookTask),
				mode: "sub-task",
				triggeringUserId: currentUserId(),
				runAsUserId: currentUserId(),
				title: `Post-run hook: ${hookTask.name}`,
				inputs: { run_id: triggerRunId },
			})
			await pumpRun(
				`hook:${hookTask.id}:${triggerRunId}`,
				hookTask,
				settings,
				{ abort: new AbortController() },
				hookLogger,
				() => {},
				{
					initialOutputs: { run_id: triggerRunId },
					durableTaskRunId: hookLogger.runId,
				},
			)
		} finally {
			releaseTaskRun?.()
		}
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err)
		console.error("Post-run hook failed:", msg)
	}
}
