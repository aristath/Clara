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
import { resolveExecutionMode, type ExecutionMode } from "../execution-policy"
import { errorMessage } from "@clara/shared"
import { isCoordinatorTool, workflowNames } from "../workflows/spec"
import { getSessionGoal } from "../../chat/goals"
import { COMIC_AGENT_TOOLS } from "../comic-strips/coordinator"

const executors = new Map<string, ToolJobExecutor>()
const overrides = new Map<string, (signal: AbortSignal) => Promise<string | ToolResult>>()
let timer: ReturnType<typeof setInterval> | null = null
let stopping = false
let initializing = false
let profileRetry: ReturnType<typeof setTimeout> | undefined

export function getToolJobExecutor(): ToolJobExecutor {
	const userId = currentUserId()
	let executor = executors.get(userId)
	if (!executor) {
		executor = new ToolJobExecutor(getToolJobStore(), {
			canStart: (job) => {
				if (initializing && job.resources.length) return false
				const goal = job.owner.goalId ? getSessionGoal(job.owner.sessionId) : null
				return goal?.id !== job.owner.goalId || goal?.status !== "paused"
			},
			isCoordinator: (job) => isCoordinatorTool(job.name) || job.name === "run_playbook",
			canResume: (job) =>
				job.name === "run_playbook" ||
				COMIC_AGENT_TOOLS.has(job.name) ||
				job.name === "generate_comic_strip" ||
				workflowNames.has(job.name) ||
				["generate_video", "generate_clara_animation"].includes(job.name),
			holdPendingResources: (job) => job.external.some((external) => external.kind === "video"),
			execute: async (job, signal) =>
				runWithUserContext(userId, async () => {
					const override = overrides.get(job.id)
					try {
						const goal = job.owner.goalId ? getSessionGoal(job.owner.sessionId) : null
						if (
							job.owner.goalId &&
							(goal?.id !== job.owner.goalId || ["completed", "cancelled"].includes(goal.status))
						)
							return {
								ok: false,
								text: "The goal was closed before this job started.",
								data: { cancelled: true },
							}
						const raw = override
							? await override(signal)
							: await (await import("./backend")).executeDetachedTool(job, signal)
						return normalizeOutcome(job.name, raw)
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

export async function dispatchToolJob(input: {
	name: string
	args: Record<string, unknown>
	callId: string
	mode: ExecutionMode
	owner: JobOwner
	resources: string[]
	dependencies: string[]
	signal?: AbortSignal
	execute?: (signal: AbortSignal) => Promise<string | ToolResult>
}): Promise<ToolResult> {
	input.signal?.throwIfAborted()
	resolveExecutionMode(input.name, input.args, { mode: input.mode })
	if (input.owner.userId !== currentUserId()) throw new Error("Tool job owner does not match the execution context")
	const executor = getToolJobExecutor()
	const job = executor.store.create(input)
	if (input.execute && job.status === "queued") overrides.set(job.id, input.execute)
	// Admission and storage finish before the acknowledgement. Execution owns
	// its own signal; normal chat completion does not cancel detached jobs.
	void executor.tick().catch((error: unknown) => console.error("Tool queue failed:", errorMessage(error)))
	if (input.mode === "async") {
		startToolJobs()
		return {
			ok: true,
			text: "Tool job accepted. Completion is pending; do not submit a duplicate.",
			execution: { mode: "async", jobId: job.id, status: "accepted" },
			data: { status: "accepted", job_id: job.id },
		}
	}
	const abort = () => {
		if (input.name === "run_playbook" && input.signal?.reason instanceof RuntimeShutdownError) return
		void executor
			.cancel(job.id)
			.catch((error: unknown) => console.error("Tool cancellation failed:", errorMessage(error)))
	}
	input.signal?.addEventListener("abort", abort, { once: true })
	try {
		const completed = await executor.wait(job.id, input.signal)
		return {
			...(completed.result ?? { ok: false, text: `Tool job ${completed.status}.` }),
			resultId: `job:${job.id}:result`,
			resultUpdatedAt: completed.updatedAt,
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
	const job = await getToolJobExecutor().wait(id, signal, timeoutMs)
	return {
		...(job.result ?? { ok: false, text: `Tool job ${job.status}.` }),
		resultId: `job:${job.id}:result`,
		resultUpdatedAt: job.updatedAt,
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
