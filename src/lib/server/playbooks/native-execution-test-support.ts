import { randomUUID } from "node:crypto"
import type { Settings } from "$lib/types/settings"
import type { PlaybookDefinition } from "$lib/types/playbook"
import { currentUserId } from "../core/users"
import { interpretationCall } from "./interpretation-engine"
import { domainQueryAsync, executionHostIdentity, registerExecutionHost } from "../core/domain-client"
import { RuntimeShutdownError } from "../core/shutdown"
import { observeNativePlaybookTransport, publishRuntimeOperations } from "../../../server/native-playbook-test-support"
import type { ExecutionEvent, ExecutionStep, ExecutionTarget } from "$lib/types/playbook-execution"

// Exercise the actual registered runner, single canonical store and native
// capabilities. Tests supply disposable definitions and keep their assertions.
export async function collectNativeExecution(
	target: ExecutionTarget,
	settings: Settings,
	options: {
		signal?: AbortSignal
		initialOutputs?: Record<string, string>
		reasoningEffort?: string | null
		resume?: { completedOutputs: Map<string, string> }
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
		user = currentUserId()
	const operations: { method: string; args: unknown[] }[] = [
		{
			method: "createPlaybookRun",
			args: [
				{
					id,
					playbookId: target.id,
					mode: "manual",
					runAsUserId: user,
					triggeringUserId: user,
					status: "queued",
				},
			],
		},
	]
	const metadata = interpretationCall<Record<string, { stepType: string }>>("execution-metadata", [target.steps])
	for (const [key, output] of options.resume?.completedOutputs ?? []) {
		const slash = key.lastIndexOf("/"),
			step = key.slice(slash + 1),
			path = key.slice(0, slash)
		operations.push(
			{
				method: "upsertPlaybookRunStep",
				args: [{ runId: id, stepId: key, stepType: metadata[step].stepType, status: "succeeded" }],
			},
			{
				method: "appendPlaybookRunEvent",
				args: [
					id,
					"node:complete",
					{ type: "node:complete", id: step, ...(slash < 0 ? {} : { loopPath: path }), output },
					key,
				],
			},
		)
	}
	await publishRuntimeOperations(operations)
	registerExecutionHost()
	const events: ExecutionEvent[] = []
	const release = observeNativePlaybookTransport(id, (line) => {
		if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)) as ExecutionEvent)
	})
	const signal = options.signal
	let cancellation: Promise<unknown> | undefined
	const cancel = () => {
		cancellation = domainQueryAsync({
			domain: "playbook-execution",
			user,
			command: "cancel",
			executionHost: executionHostIdentity,
			id,
			wait: true,
			shutdown: signal?.reason instanceof RuntimeShutdownError,
		})
	}
	signal?.addEventListener("abort", cancel, { once: true })
	try {
		const reply = await domainQueryAsync({
			domain: "playbook-execution",
			user,
			command: "run",
			executionHost: executionHostIdentity,
			callId: `${executionHostIdentity}:playbook:${id}:${randomUUID()}`,
			runId: id,
			streamId: id,
			cancelled: signal?.aborted === true,
			shutdown: signal?.reason instanceof RuntimeShutdownError,
			request: {
				playbook,
				settings,
				durablePlaybookRunId: id,
				initialOutputs: options.initialOutputs,
				reasoningEffort: options.reasoningEffort,
				ignoreAgentIdle: true,
			},
		})
		if (reply.error) throw new Error(reply.error)
		return events
	} finally {
		signal?.removeEventListener("abort", cancel)
		await cancellation
		release()
	}
}
