import { getWorkflow } from "./workflows"
import type { Settings } from "./settings"
import { executeWorkflow } from "./executor"
import { startRunLog } from "./run-log"

/**
 * Run the configured post-run hook workflow with the trigger run id
 * injected as the `run_id` initial output. Errors are logged but never
 * propagated — the hook is best-effort.
 */
export async function fireHook(
	hookWorkflowId: string,
	triggerRunId: string,
	settings: Settings,
): Promise<void> {
	try {
		const hookWorkflow = await getWorkflow(hookWorkflowId)
		if (!hookWorkflow) return
		const hookLogger = startRunLog(hookWorkflowId, hookWorkflow.name)
		try {
			for await (const _event of executeWorkflow(hookWorkflow, settings, undefined, hookLogger, {
				run_id: triggerRunId,
			})) {
				/* drain */
			}
			hookLogger.finish("done")
		} catch {
			hookLogger.finish("error")
		}
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err)
		console.error("Post-run hook failed:", msg)
	}
}
