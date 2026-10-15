import { jobResourceStateAvailable } from "./files"
import { JobStorageError } from "./records"
import { RuntimeShutdownError } from "../../core/shutdown"
import { errorMessage } from "@clara/shared"
import type { ToolResult } from "../types"
import { ToolJobStore, terminalJobStatuses, type ToolJob, type ToolJobMetadata, type ExternalJob } from "./store"
import { resultJobStatus } from "./outcome"

export interface JobBackend {
	canStart?(job: ToolJobMetadata): boolean
	isCoordinator?(job: ToolJobMetadata): boolean
	canResume?(job: ToolJobMetadata): boolean
	holdPendingResources?(job: ToolJobMetadata): boolean
	execute(job: ToolJob, signal: AbortSignal): Promise<ToolResult>
	track?(job: ToolJob, result: ToolResult): ExternalJob[]
	poll?(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null>
	cancelExternal?(job: ToolJob): Promise<void>
	deliver?(job: ToolJobMetadata): Promise<void | boolean>
}

// Host resources are shared across profile executors, not just across one chat.
const resourceOwners = new Map<string, string>()

export class ToolJobExecutor {
	private active = new Map<string, { abort: AbortController; promise: Promise<void>; coordinator: boolean }>()
	private stopped = false
	private failuresRecovered = false
	private interrupted = new Set<string>()
	private pumping = false
	private nextPoll = new Map<string, number>()
	constructor(
		readonly store: ToolJobStore,
		private backend: JobBackend,
		private concurrency = 8,
	) {}

	restoreReservations(): void {
		for (const job of this.store.listMetadata(["pending"]))
			if (this.backend.holdPendingResources?.(job))
				for (const key of job.resources) resourceOwners.set(key, job.id)
	}
	async recover(dispatch = true): Promise<void> {
		if (!this.failuresRecovered) {
			this.store.recoverFailures()
			this.failuresRecovered = true
		}
		for (const job of this.store.listMetadata(["running"])) {
			if (this.active.has(job.id)) continue
			this.interrupted.add(job.id)
		}
		for (const id of [...this.interrupted]) {
			try {
				const job = this.store.getMetadata(id)
				if (job?.status === "running") {
					if (this.backend.canResume?.(job)) this.store.requeue(id)
					else
						this.store.finish(id, "unknown", {
							ok: false,
							text: "Execution was interrupted; its external outcome is unknown. Inspect the target before repeating this action.",
						})
				}
				this.interrupted.delete(id)
			} catch (error) {
				console.error(`Tool job ${id} recovery will retry:`, errorMessage(error))
			}
		}
		this.restoreReservations()
		if (dispatch) await this.tick()
	}

	async tick(): Promise<void> {
		if (this.stopped || this.pumping) return
		this.pumping = true
		try {
			// Remote video work keeps its GPU reservation between polls and across
			// server recovery, until worker shutdown is confirmed by the backend.
			for (const job of this.store.listMetadata(["pending"]))
				if (this.backend.holdPendingResources?.(job))
					for (const key of job.resources) resourceOwners.set(key, job.id)
			for (const job of this.store.listMetadata(["queued", "pending"])) {
				try {
					if (job.status === "queued" && job.resources.length && !jobResourceStateAvailable()) continue
					if (this.active.has(job.id)) continue
					if (job.status === "queued" && this.backend.canStart?.(job) === false) continue
					const coordinator = this.backend.isCoordinator?.(job) ?? false
					if (
						!coordinator &&
						[...this.active.values()].filter((item) => !item.coordinator).length >= this.concurrency
					)
						continue
					if ((this.nextPoll.get(job.id) ?? 0) > Date.now()) continue
					const dependencies = job.dependencies.map((id) => this.store.recoveryStatus(id))
					if (
						dependencies.some(
							(dep) => !dep || (terminalJobStatuses.includes(dep.status) && dep.status !== "succeeded"),
						)
					) {
						this.store.finish(job.id, "failed", {
							ok: false,
							text: "A prerequisite tool job did not succeed; this action was not executed.",
						})
						continue
					}
					if (dependencies.some((dep) => dep?.status !== "succeeded")) continue
					if (job.status === "queued" && job.resources.some((key) => resourceOwners.has(key))) {
						let ancestor = job.owner.parentJobId ? this.store.getMetadata(job.owner.parentJobId) : null
						let blockedByAncestor = false
						while (ancestor) {
							if (job.resources.some((key) => resourceOwners.get(key) === ancestor!.id))
								blockedByAncestor = true
							ancestor = ancestor.owner.parentJobId
								? this.store.getMetadata(ancestor.owner.parentJobId)
								: null
						}
						if (blockedByAncestor)
							this.store.finish(job.id, "failed", {
								ok: false,
								text: "An ancestor job holds a resource required by this tool; executing it here would deadlock.",
							})
						continue
					}
					if (job.status === "queued" && !this.store.claim(job.id)) continue
					if (job.status === "queued") for (const key of job.resources) resourceOwners.set(key, job.id)
					const abort = new AbortController()
					// Defer execution until the active entry exists, including for synchronous handlers.
					const promise = Promise.resolve()
						.then(async () => {
							let fullJob: ToolJob
							try {
								const saved = this.store.get(job.id)
								if (!saved) throw new JobStorageError("Tool job unavailable")
								fullJob = saved
							} catch (error) {
								console.error("Tool job payload read will retry before execution:", errorMessage(error))
								this.nextPoll.set(job.id, Date.now() + 3000)
								if (job.status === "queued") await this.save(() => this.store.requeue(job.id))
								return
							}
							return this.run(fullJob, abort.signal)
						})
						.finally(() => {
							try {
								this.release(job)
							} catch (error) {
								console.error("Tool resource release will retry:", errorMessage(error))
							}
							this.active.delete(job.id)
							if (!this.stopped)
								void this.tick().catch((e: unknown) =>
									console.error("Tool queue dispatch failed:", errorMessage(e)),
								)
						})
					this.active.set(job.id, { abort, promise, coordinator })
				} catch (error) {
					console.error(`Tool job ${job.id} scheduling will retry:`, errorMessage(error))
				}
			}
			if (this.backend.deliver)
				for (const job of this.store.undelivered()) {
					try {
						if ((await this.backend.deliver(job)) !== false) this.store.markDelivered(job.id)
					} catch (error) {
						// Delivery is retryable; execution is not. A saved image must never
						// be regenerated because its chat projection failed.
						console.error("Tool result delivery failed:", errorMessage(error))
					}
				}
		} finally {
			this.pumping = false
		}
	}
	private release(job: ToolJobMetadata): void {
		const current = this.store.getMetadata(job.id)
		if (current?.status === "pending" && this.backend.holdPendingResources?.(current)) return
		for (const key of job.resources) if (resourceOwners.get(key) === job.id) resourceOwners.delete(key)
	}
	private async save(write: () => unknown): Promise<void> {
		for (;;) {
			try {
				write()
				return
			} catch (error) {
				console.error("Tool job outcome save will retry without repeating execution:", errorMessage(error))
				if (this.stopped) return
				await new Promise<void>((resolve) => setTimeout(resolve, 3000))
			}
		}
	}
	private async run(job: ToolJob, signal: AbortSignal): Promise<void> {
		let result: ToolResult
		try {
			if (job.status === "pending") {
				if (!this.backend.poll) throw new Error("External job tracker is unavailable")
				if (job.cancelRequested) {
					try {
						await this.backend.cancelExternal?.(job)
					} catch (error) {
						console.error("External cancellation will be retried:", errorMessage(error))
					}
				}
				const polled = await this.backend.poll(job, signal)
				if (polled)
					await this.save(() =>
						this.store.finish(
							job.id,
							resultJobStatus(polled, this.store.getMetadata(job.id)?.cancelRequested === true),
							polled,
						),
					)
				else this.nextPoll.set(job.id, Date.now() + 1000)
				return
			}
			signal.throwIfAborted()
			result = await this.backend.execute(job, signal)
		} catch (error) {
			if (job.status === "pending" && signal.aborted) return
			if (error instanceof JobStorageError && (job.status === "pending" || this.backend.canResume?.(job))) {
				// Coordinator checkpoints/call identities make this retry resumable, never an arbitrary action replay.
				if (job.status !== "pending") await this.save(() => this.store.requeue(job.id))
				this.nextPoll.set(job.id, Date.now() + 3000)
				return
			}
			if (
				job.name === "run_playbook" &&
				signal.reason instanceof RuntimeShutdownError &&
				!this.store.getMetadata(job.id)?.cancelRequested
			)
				return
			await this.save(() =>
				this.store.finish(job.id, signal.aborted ? "cancelled" : "failed", {
					ok: false,
					text: errorMessage(error),
				}),
			)
			return
		}
		// Once execution returned, retry only persistence. Never send a completed action through execute again.
		const external = result.ok ? (this.backend.track?.(job, result) ?? []) : []
		if (external.length) await this.save(() => this.store.pending(job.id, external, result))
		else
			await this.save(() =>
				this.store.finish(
					job.id,
					resultJobStatus(result, this.store.getMetadata(job.id)?.cancelRequested === true),
					result,
				),
			)
	}

	async wait(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<ToolJob> {
		const started = Date.now()
		for (;;) {
			signal?.throwIfAborted()
			const job = this.store.getMetadata(id)
			if (!job) throw new Error("Tool job not found")
			if (terminalJobStatuses.includes(job.status)) return this.store.get(id)!
			if (timeoutMs !== undefined && Date.now() - started >= timeoutMs)
				throw new Error("Tool job is still running; waiting timed out. Do not submit a duplicate.")
			await this.tick()
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer)
					signal?.removeEventListener("abort", done)
					resolve()
				}
				const timer = setTimeout(done, 25)
				signal?.addEventListener("abort", done, { once: true })
			})
		}
	}
	async cancel(id: string): Promise<ToolJob> {
		const job = this.store.get(id)
		if (!job) throw new Error("Tool job not found")
		if (terminalJobStatuses.includes(job.status)) return job
		this.store.requestCancellation(id)
		this.active.get(id)?.abort.abort()
		if (job.external.length) await this.backend.cancelExternal?.(job)
		// A running handler may be uninterruptible. Preserve its reported outcome
		// rather than falsely claiming that an external side effect was undone.
		const active = this.active.get(id)
		if (active) await active.promise
		const current = this.store.get(id)!
		if (!terminalJobStatuses.includes(current.status)) {
			const lateExternal = current.external.filter(
				(external) => !job.external.some((old) => old.kind === external.kind && old.id === external.id),
			)
			if (lateExternal.length) await this.backend.cancelExternal?.({ ...current, external: lateExternal })
			if (current.external.length && this.backend.poll) {
				const outcome = await this.backend.poll(current, new AbortController().signal)
				if (outcome) this.store.finish(id, resultJobStatus(outcome, true), outcome)
				// The external service may still be stopping. Keep its handle until
				// observation proves a terminal state; never claim it was undone.
			} else this.store.finish(id, "cancelled", { ok: false, text: "Tool job cancelled." })
		}
		const result = this.store.get(id)!
		if (terminalJobStatuses.includes(result.status)) this.release(result)
		return result
	}
	async shutdown(): Promise<void> {
		this.stopped = true
		for (const item of this.active.values()) item.abort.abort(new RuntimeShutdownError())
		await Promise.allSettled([...this.active.values()].map((item) => item.promise))
		for (const [key, owner] of resourceOwners) if (this.store.getMetadata(owner)) resourceOwners.delete(key)
	}
}
