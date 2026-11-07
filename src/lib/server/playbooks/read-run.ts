import { setTimeout as delay } from "node:timers/promises"
import { getAppHandle, type PlaybookRun, type PlaybookRunStatus } from "../core/app-store"

export const PLAYBOOK_RUN_TERMINAL_STATUSES = new Set<PlaybookRunStatus>([
	"succeeded",
	"failed",
	"cancelled",
	"interrupted",
])
const PLAYBOOK_RUN_WAIT_POLL_MS = 1000

export interface PlaybookRunOutput {
	stepId: string | null
	label: string | null
	output: string
}

export async function readPlaybookRun(
	runId: string,
	waitSeconds: number,
	signal?: AbortSignal,
): Promise<{ run: PlaybookRun; output: PlaybookRunOutput | null; waitedMs: number }> {
	signal?.throwIfAborted()
	const startedAt = Date.now()
	const deadline = startedAt + waitSeconds * 1000
	let run = getAppHandle().getPlaybookRun(runId)
	while (run && !PLAYBOOK_RUN_TERMINAL_STATUSES.has(run.status) && Date.now() < deadline) {
		try {
			await delay(Math.min(PLAYBOOK_RUN_WAIT_POLL_MS, Math.max(1, deadline - Date.now())), undefined, {
				signal,
				ref: false,
			})
		} catch (error) {
			// Cancellation cannot undo a completed save. Prefer a proven terminal outcome.
			const completed = getAppHandle().getPlaybookRun(runId)
			if (!signal?.aborted || !completed || !PLAYBOOK_RUN_TERMINAL_STATUSES.has(completed.status)) throw error
		}
		run = getAppHandle().getPlaybookRun(runId)
	}
	if (!run) throw new Error(`Playbook run "${runId}" not found`)
	return {
		run,
		output: getAppHandle().getPlaybookRunOutput(runId),
		waitedMs: Date.now() - startedAt,
	}
}
