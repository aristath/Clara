import { randomUUID } from "node:crypto"
import { RuntimeShutdownError } from "../../core/shutdown"
import { currentUserId } from "../../core/users"
import { domainQueryAsync, executionHostIdentity, registerExecutionHost } from "../../core/domain-client"
import { conversationObservations } from "../../chat/conversation-engine"
import { decodeGoReply } from "../../core/go-engine"
import { getToolJobStore } from "./runtime-store"
import { jobFacts } from "./runtime-policy"
import type { ToolJob, JobOwner } from "./store"
import type { ToolResult } from "../types"

interface ToolJobRequest {
	name: string
	args: Record<string, unknown>
	callId: string
	owner: JobOwner
	resources: string[]
	dependencies: string[]
	signal?: AbortSignal
	toolContext?: Record<string, unknown>
}

let lifecycle: { started: Promise<unknown>; supervisor: Promise<void> } | undefined
let stopping: Promise<void> | undefined

async function execution<T>(command: string, fields: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
	registerExecutionHost()
	const reply = await domainQueryAsync<T>(
		{
			domain: "execution-host",
			command,
			user: currentUserId(),
			executionHost: executionHostIdentity,
			checkpoint: conversationObservations(),
			facts: jobFacts(),
			...fields,
		},
		undefined,
		signal,
	)
	if (reply.conversation) conversationObservations(reply.conversation)
	try {
		return decodeGoReply<T>({ ...reply, value: reply.result })
	} catch (error) {
		if (error instanceof Error) {
			const details = reply as unknown as Record<string, unknown>
			for (const field of ["result", "outcomeUnknown", "status", "body", "timeout", "reason"])
				if (Object.hasOwn(details, field)) Object.assign(error, { [field]: details[field] })
		}
		throw error
	}
}

/** Raw immediate calls share Go's driver; publication explicitly settles them. */
export async function invokeNativeTool(input: ToolJobRequest): Promise<string | ToolResult | null> {
	const frozen = request(input)
	await ready()
	frozen.signal?.throwIfAborted()
	const fields = { input: frozen.input, toolContext: frozen.toolContext }
	const pending = execution<string | ToolResult | null>("invoke", fields)
	return observe(pending, frozen.signal, () => {
		if (frozen.signal?.reason instanceof RuntimeShutdownError) return
		void execution("cancel-invoke", fields).catch((error: unknown) =>
			console.warn("Direct tool cancellation remains pending:", error),
		)
	})
}

export async function acknowledgeNativeTool(input: Pick<ToolJobRequest, "name" | "callId" | "owner">): Promise<void> {
	await execution("ack-invoke", { input })
}

/** One reconnecting lifecycle subscription; Go owns discovery and every timer. */
export function startToolJobs(): void {
	if (lifecycle || stopping) return
	const started = execution("start")
	const supervisor = started
		.then(() => execution("supervise"))
		.then(() => undefined)
		.catch((error: unknown) => console.warn("Native tool supervision needs recovery:", error))
	// Losing this observation does not stop Go's owner. Keep its lifetime until
	// native drain succeeds, including when a start acknowledgement was lost.
	lifecycle = { started, supervisor }
}

async function ready(): Promise<void> {
	if (stopping) throw new RuntimeShutdownError()
	startToolJobs()
	const current = lifecycle!
	await current.started.catch(() => execution("start"))
	if (stopping || lifecycle !== current) throw new RuntimeShutdownError()
}

/** Stop observing locally without discarding the native invocation or its reply. */
function observe<T>(pending: Promise<T>, signal?: AbortSignal, abort?: () => void): Promise<T> {
	if (!signal) return pending
	let cancelled!: () => void
	const stopped = new Promise<void>((resolve) => {
		cancelled = () => resolve()
		signal.addEventListener("abort", cancelled, { once: true })
		if (signal.aborted) resolve()
	})
	return Promise.race([
		pending,
		stopped.then(() => {
			abort?.()
			signal.throwIfAborted()
			return pending
		}),
	]).finally(() => signal.removeEventListener("abort", cancelled))
}

function request(input: ToolJobRequest) {
	if (stopping) throw new RuntimeShutdownError()
	input.signal?.throwIfAborted()
	if (input.owner.userId !== currentUserId()) throw new Error("Tool job owner does not match the execution context")
	const { signal, toolContext, ...job } = input
	return { signal, ...structuredClone({ input: job, toolContext }) }
}

/** Media-library admission shares the same native queue as foreground tools. */
export async function enqueueToolJob(input: ToolJobRequest): Promise<ToolJob> {
	const frozen = request(input)
	await ready()
	frozen.signal?.throwIfAborted()
	return execution("enqueue", { input: frozen.input, toolContext: frozen.toolContext })
}

export async function dispatchToolJob(input: ToolJobRequest): Promise<ToolResult> {
	const frozen = request(input)
	await ready()
	frozen.signal?.throwIfAborted()
	const pending = execution<ToolJob>("dispatch", { input: frozen.input, toolContext: frozen.toolContext })
	const job = await observe(pending, frozen.signal, () => {
		// Application shutdown drains accepted work through Go's own policy.
		if (frozen.signal?.reason instanceof RuntimeShutdownError) return
		void execution("cancel-input", { input: frozen.input }).catch((error: unknown) =>
			console.warn("Tool cancellation remains pending:", error),
		)
	})
	return { ...(job.result ?? { ok: false, text: `Tool job ${job.status}.` }) }
}

export function toolJobStatus(id: string): ToolJob {
	const job = getToolJobStore().get(id)
	if (job?.owner.userId !== currentUserId()) throw new Error("Tool job not found")
	return job
}

export async function waitForToolJob(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<ToolResult> {
	signal?.throwIfAborted()
	await ready()
	const job = await observe(execution<ToolJob>("wait", { id, timeoutMs }, signal), signal)
	return { ...(job.result ?? { ok: false, text: `Tool job ${job.status}.` }) }
}

export async function cancelToolJob(id: string): Promise<ToolJob> {
	return execution("cancel", { id })
}

export async function cancelRunToolJobs(runId: string): Promise<void> {
	await Promise.allSettled(
		getToolJobStore()
			.listMetadata(["queued", "running", "pending"])
			.filter((job) => job.owner.runId === runId)
			.map((job) => cancelToolJob(job.id)),
	)
}

export function stopToolJobs(): Promise<void> {
	if (stopping) return stopping
	const current = lifecycle
	if (!current) return Promise.resolve()
	stopping = (async () => {
		await current.started.catch(() => undefined)
		await execution("stop")
		await current.supervisor
		if (lifecycle === current) lifecycle = undefined
	})().finally(() => {
		stopping = undefined
	})
	return stopping
}

export function toolJobRunId(): string {
	return randomUUID()
}
