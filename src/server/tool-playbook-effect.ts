import type { ToolJob } from "$lib/server/tools/jobs/model"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { currentUserId } from "$lib/server/core/users"
import { startManualPlaybookRun, cancelManualPlaybookRun } from "$lib/server/playbooks/manual-runs"
import { readPlaybookRun } from "$lib/server/playbooks/read-run"

export async function manualPlaybookEffect(
	effect: {
		playbookId: string
		inputs: Record<string, unknown>
		runId?: string
		reasoning_effort?: unknown
		queue?: boolean
	},
	job: ToolJob,
	signal: AbortSignal,
) {
	signal.throwIfAborted()
	const { playbookRunId } = await startManualPlaybookRun({
		playbookId: effect.playbookId,
		runId: effect.runId ?? job.id,
		triggeringUserId: currentUserId(),
		body: { inputs: effect.inputs, reasoning_effort: effect.reasoning_effort },
		...(effect.queue === undefined ? {} : { queue: effect.queue }),
	})
	return waitForManualPlaybook(effect.playbookId, playbookRunId, signal)
}

async function waitForManualPlaybook(playbookId: string, playbookRunId: string, signal: AbortSignal) {
	const cancel = () => {
		if (!(signal.reason instanceof RuntimeShutdownError)) cancelManualPlaybookRun(playbookId, playbookRunId)
	}
	signal.addEventListener("abort", cancel, { once: true })
	if (signal.aborted) cancel()
	try {
		return await readPlaybookRun(playbookRunId, Infinity, signal)
	} finally {
		signal.removeEventListener("abort", cancel)
	}
}
