import { getTask } from "./definitions"
import { enqueueTaskRun } from "../scheduling/queue"

/**
 * Run the configured post-run hook task with the trigger run id injected
 * as the `run_id` initial output. Errors are logged but never propagated.
 */
export async function fireHook(
	hookTaskId: string,
	triggerRunId: string,
): Promise<void> {
	try {
		const hookTask = getTask(hookTaskId)
		if (!hookTask) return
		await enqueueTaskRun({
			task: hookTask.id,
			title: `Post-run hook: ${hookTask.name}`,
			inputs: { run_id: triggerRunId },
			dedupeKey: `post-run-hook:${hookTask.id}:${triggerRunId}`,
		})
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err)
		console.error("Post-run hook failed:", msg)
	}
}
