import type { Settings } from "$lib/types/settings"
import type { PlaybookDefinition } from "$lib/types/playbook"
import type { PlaybookInputs } from "@clara/shared"
import { randomUUID } from "node:crypto"
import { domainQueryAsync, executionHostIdentity, registerExecutionHost } from "../core/domain-client"
import { RuntimeShutdownError } from "../core/shutdown"
import { currentUserId } from "../core/users"
import type { ToolPermissionScope } from "../tools/permissions"
import { setNativePlaybookWriter } from "./live-run-streams"

export interface PumpRunOptions {
	toolPermissionScope?: ToolPermissionScope
	playbookStack?: string[]
	reasoningEffort?: string | null
	initialOutputs?: PlaybookInputs
	durablePlaybookRunId: string
	agentWorkOwned?: boolean
	ignoreAgentIdle?: boolean
	onFinished?: () => void
}

/** The remaining queue selects work; Core owns this registered invocation. */
export async function pumpRun(
	id: string,
	playbook: PlaybookDefinition,
	settings: Settings,
	entry: { abort: AbortController },
	write: (line: string) => void,
	options: PumpRunOptions,
): Promise<"done" | "error" | "cancelled"> {
	registerExecutionHost()
	const user = currentUserId()
	const { onFinished, ...request } = options
	const release = setNativePlaybookWriter(id, write)
	const signal = entry.abort.signal
	let cancellation: Promise<unknown> | undefined
	const cancel = () => {
		cancellation = domainQueryAsync({
			domain: "playbook-execution",
			user,
			command: "cancel",
			executionHost: executionHostIdentity,
			id,
			wait: true,
			shutdown: signal.reason instanceof RuntimeShutdownError,
		}).catch((error: unknown) => console.warn("Playbook cancellation retains its original invocation:", error))
	}
	signal.addEventListener("abort", cancel, { once: true })
	try {
		const reply = await domainQueryAsync<"done" | "error" | "cancelled">({
			domain: "playbook-execution",
			user,
			command: "run",
			executionHost: executionHostIdentity,
			callId: `${executionHostIdentity}:playbook:${options.durablePlaybookRunId}:${randomUUID()}`,
			runId: options.durablePlaybookRunId,
			streamId: id,
			cancelled: signal.aborted,
			shutdown: signal.reason instanceof RuntimeShutdownError,
			request: { ...request, playbook, settings },
		})
		if (reply.error) throw new Error(reply.error)
		return reply.result
	} finally {
		signal.removeEventListener("abort", cancel)
		await cancellation
		release()
		try {
			onFinished?.()
		} catch (error) {
			console.error("Run completion callback failed:", error)
		}
	}
}
