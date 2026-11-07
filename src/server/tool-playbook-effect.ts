import type { Settings } from "$lib/types/settings"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import type { ToolPermissionScope } from "$lib/server/tools/permissions"
import { getAppHandle } from "$lib/server/core/app-store"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { currentUserId } from "$lib/server/core/users"
import { startManualPlaybookRun, cancelManualPlaybookRun } from "$lib/server/playbooks/manual-runs"
import { runNestedPlaybook } from "$lib/server/playbooks/nested-playbook"
import { readPlaybookRun } from "$lib/server/playbooks/read-run"

export async function manualPlaybookEffect(
	effect: { playbookId: string; inputs: Record<string, unknown>; runId?: string; reasoning_effort?: unknown },
	job: ToolJob,
	signal: AbortSignal,
) {
	signal.throwIfAborted()
	const { playbookRunId } = await startManualPlaybookRun({
		playbookId: effect.playbookId,
		runId: effect.runId ?? job.id,
		triggeringUserId: currentUserId(),
		body: { inputs: effect.inputs, reasoning_effort: effect.reasoning_effort },
	})
	return waitForManualPlaybook(effect.playbookId, playbookRunId, signal)
}

/** Existing M4 runner lifecycle; Go supplies the prepared request and shapes its raw outcome. */
export async function toolPlaybookEffect(
	effect: { playbookId: string; inputs: Record<string, unknown>; settings: Settings; scope?: ToolPermissionScope },
	job: ToolJob,
	signal: AbortSignal,
) {
	signal.throwIfAborted()
	const { playbookId, inputs, settings, scope } = effect
	const parent = getAppHandle().getPlaybookRun(job.owner.playbookRunId ?? job.owner.runId)
	if (parent)
		return {
			output: await runNestedPlaybook({
				parentRunId: parent.id,
				callId: job.id,
				toolJobId: job.id,
				playbookId,
				inputs,
				settings,
				toolPermissionScope: scope,
				stack: [parent.playbookId],
				signal,
				onEvent: () => undefined,
			}),
		}
	const { playbookRunId } = await startManualPlaybookRun({
		playbookId,
		runId: job.id,
		triggeringUserId: currentUserId(),
		body: { inputs },
		queue: true,
	})
	return waitForManualPlaybook(playbookId, playbookRunId, signal)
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
