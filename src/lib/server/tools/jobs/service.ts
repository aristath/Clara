import { isLegacyMemory } from "../../memory/active"
import { RuntimeShutdownError } from "../../core/shutdown"
import { USERS_DIR } from "../../core/paths"
import { randomUUID } from "node:crypto"
import { currentUserId, runWithUserContext, loadProfiles } from "../../core/users"
import { getToolJobStore } from "./runtime-store"
import { ToolJobExecutor } from "./executor"
import { type ToolJob, type JobOwner } from "./store"
import { jobPolicy } from "./runtime-policy"
import type { ToolResult } from "../types"
import { errorMessage } from "@clara/shared"

const executors = new Map<string, ToolJobExecutor>()
const overrides = new Map<string, (signal: AbortSignal) => Promise<string | ToolResult>>()
let timer: ReturnType<typeof setInterval> | null = null
let stopping = false
let initializing = true
const checkpointCleanedAt = new Map<string, number>()
let profileRetry: ReturnType<typeof setTimeout> | undefined

export function getToolJobExecutor(): ToolJobExecutor {
	const userId = currentUserId()
	let executor = executors.get(userId)
	if (!executor) {
		if (stopping) throw new RuntimeShutdownError()
		executor = new ToolJobExecutor(getToolJobStore(), {
			runtimeFacts: () => ({ legacy: isLegacyMemory(), initializing }),
			execute: async (job, signal) =>
				runWithUserContext(userId, async () => {
					const override = overrides.get(job.id)
					try {
						return override
							? await override(signal)
							: await (await import("./backend")).executeDetachedTool(job, signal)
					} finally {
						overrides.delete(job.id)
					}
				}),
			poll: (job, signal) =>
				runWithUserContext(userId, async () => (await import("./backend")).pollExternalJobs(job, signal)),
			cancelExternal: (job) =>
				runWithUserContext(userId, async () => (await import("./backend")).cancelExternalJobs(job)),
			deliver: (job) =>
				runWithUserContext(userId, async () =>
					(await import("../../chat/tool-job-delivery")).deliverToolJob(job),
				),
		})
		executors.set(userId, executor)
		void executor
			.recover(!initializing)
			.catch((error: unknown) => console.error("Tool job recovery failed:", errorMessage(error)))
	}
	return executor
}

interface ToolJobRequest {
	name: string
	args: Record<string, unknown>
	callId: string
	owner: JobOwner
	resources: string[]
	dependencies: string[]
	signal?: AbortSignal
	execute?: (signal: AbortSignal) => Promise<string | ToolResult>
}

/** Admission for the media-library HTTP workflow; model tool calls use dispatchToolJob and wait. */
export function enqueueToolJob(input: ToolJobRequest): ToolJob {
	if (stopping) throw new RuntimeShutdownError()
	input.signal?.throwIfAborted()
	if (input.owner.userId !== currentUserId()) throw new Error("Tool job owner does not match the execution context")
	const executor = getToolJobExecutor()
	const job = executor.store.create(input)
	if (input.execute && job.status === "queued") overrides.set(job.id, input.execute)
	startToolJobs()
	void executor.tick().catch((error: unknown) => console.error("Tool queue failed:", errorMessage(error)))
	return job
}

export async function dispatchToolJob(input: ToolJobRequest): Promise<ToolResult> {
	const job = enqueueToolJob(input)
	const executor = getToolJobExecutor()
	const abort = () => {
		// Executor shutdown applies native recovery policy. It is not a user cancellation.
		if (input.signal?.reason instanceof RuntimeShutdownError) return
		void executor
			.cancel(job.id)
			.catch((error: unknown) => console.error("Tool cancellation failed:", errorMessage(error)))
	}
	input.signal?.addEventListener("abort", abort, { once: true })
	try {
		const completed = await executor.wait(job.id, input.signal)
		await executor.acknowledgeFailure(job.id)
		return {
			...(completed.result ?? { ok: false, text: `Tool job ${completed.status}.` }),
		}
	} finally {
		input.signal?.removeEventListener("abort", abort)
		overrides.delete(job.id)
	}
}

export function toolJobStatus(id: string): ToolJob {
	const job = getToolJobExecutor().store.get(id)
	if (job?.owner.userId !== currentUserId()) throw new Error("Tool job not found")
	return job
}
export function existingToolJobExecutor(): ToolJobExecutor | undefined {
	return executors.get(currentUserId())
}
function requireOwnedJob(id: string): void {
	if (getToolJobExecutor().store.getMetadata(id)?.owner.userId !== currentUserId())
		throw new Error("Tool job not found")
}
export async function waitForToolJob(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<ToolResult> {
	requireOwnedJob(id)
	const executor = getToolJobExecutor()
	const job = await executor.wait(id, signal, timeoutMs)
	await executor.acknowledgeFailure(id)
	return {
		...(job.result ?? { ok: false, text: `Tool job ${job.status}.` }),
	}
}
export async function cancelToolJob(id: string): Promise<ToolJob> {
	requireOwnedJob(id)
	return getToolJobExecutor().cancel(id)
}
export async function cancelRunToolJobs(runId: string): Promise<void> {
	const executor = getToolJobExecutor()
	await Promise.allSettled(
		executor.store
			.listMetadata(["queued", "running", "pending"])
			.filter((j) => j.owner.runId === runId)
			.map((j) => executor.cancel(j.id)),
	)
}

export function startToolJobs(): void {
	if (timer || stopping) return
	const timing = jobPolicy<{ poll: number; storage: number; cleanup: number }>("delays", null)
	const tick = () => {
		for (const userId of executors.keys())
			void runWithUserContext(userId, async () => {
				const executor = getToolJobExecutor()
				await executor.recover(false)
				await executor.tick()
				if (Date.now() - (checkpointCleanedAt.get(userId) ?? 0) > timing.cleanup) {
					try {
						;(await import("../../chat/tool-checkpoints")).pruneToolCheckpoints(executor.store)
					} catch (error) {
						console.warn("Tool checkpoint cleanup deferred; saved work preserved:", errorMessage(error))
					}
					checkpointCleanedAt.set(userId, Date.now())
				}
				const events = await import("../../chat/tool-job-failures")
				events.dispatchToolFailures()
			}).catch((error: unknown) => console.error("Tool job supervision failed:", errorMessage(error)))
	}
	timer = setInterval(tick, timing.poll)
	timer.unref()
	const discover = () => {
		if (stopping || !timer) return
		initializing = true
		const owner = timer
		void loadProfiles()
			.then((profiles) => {
				if (stopping || timer !== owner) return
				const users = jobPolicy<string[]>("profiles", {
					directory: USERS_DIR,
					configured: profiles.map((profile) => profile.id),
				})
				const failures: unknown[] = []
				for (const userId of users)
					runWithUserContext(userId, () => {
						try {
							getToolJobExecutor().restoreReservations()
						} catch (error) {
							failures.push(error)
						}
					})
				if (failures.length) throw new AggregateError(failures, "Tool job inventories remain unavailable")
				initializing = false
			})
			.catch((error: unknown) => {
				console.error("Tool job profile recovery will retry:", errorMessage(error))
				if (!stopping && timer === owner) {
					profileRetry = setTimeout(discover, timing.storage)
					profileRetry.unref()
				}
			})
			.finally(() => {
				if (timer === owner) tick()
			})
	}
	discover()
}
export async function stopToolJobs(): Promise<void> {
	stopping = true
	if (profileRetry) clearTimeout(profileRetry)
	profileRetry = undefined
	if (timer) clearInterval(timer)
	timer = null
	initializing = true
	await Promise.allSettled([...executors.values()].map((e) => e.shutdown()))
	overrides.clear()
	executors.clear()
	stopping = false
}
export function toolJobRunId(): string {
	return randomUUID()
}
