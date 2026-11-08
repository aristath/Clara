import { randomUUID } from "node:crypto"
import type { Settings } from "$lib/types/settings"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { getAppHandle } from "../core/app-store"
import { currentUserId } from "../core/users"
import { interpretationCall } from "./interpretation-engine"
import { startLiveRunStream } from "./live-run-streams"
import { pumpRun } from "./runner"
import type { ExecutionEvent, ExecutionStep, ExecutionTarget, PlaybookExecutionResumeState } from "./execution-types"

// Exercise the actual registered runner, single canonical store and native
// capabilities. Tests supply disposable definitions and keep their assertions.
export async function collectNativeExecution(
	target: ExecutionTarget,
	settings: Settings,
	options: {
		signal?: AbortSignal
		initialOutputs?: Record<string, string>
		reasoningEffort?: string | null
		resume?: Pick<PlaybookExecutionResumeState, "completedOutputs">
	} = {},
): Promise<ExecutionEvent[]> {
	const definitionStep = (step: ExecutionStep): Record<string, unknown> => {
		const result: Record<string, unknown> = { ...step.config, ...step }
		for (const key of ["body", "yes", "no"] as const)
			if (key in step) result[key] = (step as unknown as Record<string, ExecutionStep[]>)[key].map(definitionStep)
		return result
	}
	const playbook = {
		...target,
		enabled: false,
		schedule: null,
		steps: target.steps.map(definitionStep),
	} as unknown as PlaybookDefinition
	const id = randomUUID(),
		app = getAppHandle(),
		user = currentUserId()
	app.withPlaybookTransaction(() => {
		app.createPlaybookRun({
			id,
			playbookId: target.id,
			mode: "manual",
			runAsUserId: user,
			triggeringUserId: user,
			status: "queued",
		})
		const metadata = interpretationCall<Record<string, { stepType: string }>>("execution-metadata", [target.steps])
		for (const [key, output] of options.resume?.completedOutputs ?? []) {
			const slash = key.lastIndexOf("/"),
				step = key.slice(slash + 1),
				path = key.slice(0, slash)
			app.upsertPlaybookRunStep({
				runId: id,
				stepId: key,
				stepType: metadata[step].stepType,
				status: "succeeded",
			})
			app.appendPlaybookRunEvent(
				id,
				"node:complete",
				{ type: "node:complete", id: step, ...(slash < 0 ? {} : { loopPath: path }), output },
				key,
			)
		}
	})
	const abort = new AbortController(),
		signal = options.signal
	const cancel = () => abort.abort(signal?.reason)
	signal?.addEventListener("abort", cancel, { once: true })
	if (signal?.aborted) cancel()
	const events: ExecutionEvent[] = []
	try {
		startLiveRunStream(id)
		await pumpRun(
			id,
			playbook,
			settings,
			{ abort },
			(line) => events.push(JSON.parse(line.slice(6)) as ExecutionEvent),
			{
				durablePlaybookRunId: id,
				initialOutputs: options.initialOutputs,
				reasoningEffort: options.reasoningEffort,
				ignoreAgentIdle: true,
			},
		)
		return events
	} finally {
		signal?.removeEventListener("abort", cancel)
	}
}
