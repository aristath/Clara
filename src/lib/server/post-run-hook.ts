import { getPipeline, listTasks } from "./task-pipelines"
import type { Settings } from "./settings"
import { executePipeline } from "./pipeline-executor"
import { startRunLog } from "./run-log"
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
		let releasePipelineRun: (() => void) | null = null
		try {
			releasePipelineRun = acquirePipelineRun(hookPipeline.id, {
				source: "hook",
				runId: triggerRunId,
				title: hookPipeline.name,
			})
		} catch (err) {
			if (err instanceof PipelineAlreadyRunningError) {
				console.warn(`Post-run hook skipped: ${pipelineAlreadyRunningMessage(err.active)}`)
				return
			}
			throw err
		}
		const hookLogger = startRunLog(hookPipelineId, hookPipeline.name)
		try {
			for await (const _event of executePipeline(hookPipeline, listTasks(), settings, undefined, hookLogger, {
				run_id: triggerRunId,
			})) {
				/* drain */
			}
			hookLogger.finish("done")
		} catch {
			hookLogger.finish("error")
		} finally {
			releasePipelineRun?.()
		}
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err)
		console.error("Post-run hook failed:", msg)
	}
}
