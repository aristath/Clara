import { getPipeline, listTasks } from "./task-pipelines"
import type { Settings } from "./settings"
import { startRunLog } from "./run-log"
import { pumpRun } from "./run-pump"
import { getAppHandle } from "./app-db"
import { currentUserId } from "./user-context"
import {
	acquirePipelineRun,
	PipelineAlreadyRunningError,
	pipelineAlreadyRunningMessage,
} from "./pipeline-run-guard"

/**
 * Run the configured post-run hook pipeline with the trigger run id injected
 * as the `run_id` initial output. Errors are logged but never propagated.
 */
export async function fireHook(
	hookPipelineId: string,
	triggerRunId: string,
	settings: Settings,
): Promise<void> {
	try {
		const hookPipeline = getPipeline(hookPipelineId)
		if (!hookPipeline) return
		const hookLogger = startRunLog(hookPipelineId, hookPipeline.name)
		let releasePipelineRun: (() => void) | null = null
		try {
			releasePipelineRun = acquirePipelineRun(hookPipeline.id, {
				source: "hook",
				runId: hookLogger.runId,
				title: hookPipeline.name,
			})
		} catch (err) {
			if (err instanceof PipelineAlreadyRunningError) {
				console.warn(`Post-run hook skipped: ${pipelineAlreadyRunningMessage(err.active)}`)
				return
			}
			throw err
		}
		try {
			getAppHandle().createTaskRun({
				id: hookLogger.runId,
				taskId: hookPipeline.id,
				mode: "sub-task",
				triggeringUserId: currentUserId(),
				runAsUserId: currentUserId(),
				title: `Post-run hook: ${hookPipeline.name}`,
				inputs: { run_id: triggerRunId },
			})
			await pumpRun(
				`hook:${hookPipeline.id}:${triggerRunId}`,
				hookPipeline,
				listTasks(),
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
			releasePipelineRun?.()
		}
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err)
		console.error("Post-run hook failed:", msg)
	}
}
