import { isLegacyMemory, legacyMemoryToolNames, songyaWriteToolNames } from "../../memory/active"
import { RuntimeShutdownError } from "../../core/shutdown"
import { readdir } from "node:fs/promises"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { USERS_DIR } from "../../core/paths"
import { randomUUID } from "node:crypto"
import { currentUserId, runWithUserContext, loadProfiles } from "../../core/users"
import { getToolJobStore } from "./runtime-store"
import { ToolJobExecutor } from "./executor"
import { type ToolJob, type JobOwner } from "./store"
import { normalizeOutcome, externalJobs } from "./outcome"
import type { ToolResult } from "../types"
import { errorMessage } from "@clara/shared"
import { isCoordinatorTool, workflowNames } from "../workflows/spec"

const executors = new Map<string, ToolJobExecutor>()
const overrides = new Map<string, (signal: AbortSignal) => Promise<string | ToolResult>>()
let timer: ReturnType<typeof setInterval> | null = null
let stopping = false
let initializing = false
const checkpointCleanedAt = new Map<string, number>()
let profileRetry: ReturnType<typeof setTimeout> | undefined

export function getToolJobExecutor(): ToolJobExecutor {
	const userId = currentUserId()
	let executor = executors.get(userId)
	if (!executor) {
		executor = new ToolJobExecutor(getToolJobStore(), {
			isPaused: (job) => legacyMemoryToolNames.has(job.name) && !isLegacyMemory(),
			canStart: (job) => !initializing || !job.resources.length,
			isCoordinator: (job) =>
				isCoordinatorTool(job.name) ||
				["run_playbook", "generate_image", "edit_image", "generate_video"].includes(job.name),
			canResume: (job) =>
				[
					"run_playbook",
					"generate_image",
					"edit_image",
					"generate_video",
					"image_render",
					"video_render",
				].includes(job.name) ||
				workflowNames.has(job.name) ||
				job.name === "spawn_agent" ||
				songyaWriteToolNames.has(job.name),
			holdPendingResources: (job) =>
				job.external.some((external) => external.kind === "video" && !external.metadata?.receipt),
			execute: async (job, signal) =>
				runWithUserContext(userId, async () => {
					const override = overrides.get(job.id)
					try {
						const raw = override
							? await override(signal)
							: await (await import("./backend")).executeDetachedTool(job, signal)
						return normalizeOutcome(raw)
					} finally {
						overrides.delete(job.id)
					}
				}),
			track: externalJobs,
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
		if (
			["run_playbook", "generate_image", "edit_image", "generate_video", "image_render", "video_render"].includes(
				input.name,
			) &&
			input.signal?.reason instanceof RuntimeShutdownError
		)
			return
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
	const tick = () => {
		for (const userId of executors.keys())
			void runWithUserContext(userId, async () => {
				const executor = getToolJobExecutor()
				await executor.recover(false)
				await executor.tick()
				if (Date.now() - (checkpointCleanedAt.get(userId) ?? 0) > 30_000) {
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
	timer = setInterval(tick, 1000)
	timer.unref()
	const discover = () => {
		if (stopping || !timer) return
		initializing = true
		void Promise.all([
			loadProfiles(),
			readdir(USERS_DIR, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return []
				throw error
			}),
		])
			.then(([profiles, directories]) => {
				if (stopping || !timer) return
				const users = new Set(profiles.map((profile) => profile.id))
				for (const directory of directories)
					if (directory.isDirectory() && existsSync(join(USERS_DIR, directory.name, "tool-jobs")))
						users.add(directory.name)
				// Restore every user's reservations before allowing queued resource-consuming jobs.
				for (const userId of users)
					runWithUserContext(userId, () => {
						try {
							getToolJobExecutor().restoreReservations()
						} catch (error) {
							console.error("Tool job inventory recovery will retry:", errorMessage(error))
						}
					})
			})
			.catch((error: unknown) => {
				console.error("Tool job profile recovery will retry:", errorMessage(error))
				if (!stopping && timer) {
					profileRetry = setTimeout(discover, 3000)
					profileRetry.unref()
				}
			})
			.finally(() => {
				initializing = false
				tick()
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
	await Promise.allSettled([...executors.values()].map((e) => e.shutdown()))
	overrides.clear()
	executors.clear()
	stopping = false
}
export function toolJobRunId(): string {
	return randomUUID()
}
