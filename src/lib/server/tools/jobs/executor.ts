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
	private pumping = false
	private nextPoll = new Map<string, number>()
	constructor(
		readonly store: ToolJobStore,
		private backend: JobBackend,
		private concurrency = 8,
	) {}

	async recover(): Promise<void> {
		this.store.recoverFailures()
		for (const job of this.store.listMetadata(["running"])) {
			if (this.backend.canResume?.(job)) {
				this.store.requeue(job.id)
				continue
			}
			// We cannot prove whether a remote mutation happened before the crash.
			// Never replay a started action just because its completion was lost.
			this.store.finish(job.id, "unknown", {
				ok: false,
				text: "Execution was interrupted; its external outcome is unknown. Inspect the target before repeating this action.",
			})
		}
		await this.tick()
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
				if (this.active.has(job.id)) continue
				if (job.status === "queued" && this.backend.canStart?.(job) === false) continue
				const coordinator = this.backend.isCoordinator?.(job) ?? false
				if (
					!coordinator &&
					[...this.active.values()].filter((item) => !item.coordinator).length >= this.concurrency
				)
					continue
				if (job.status === "pending" && (this.nextPoll.get(job.id) ?? 0) > Date.now()) continue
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
					.then(() => {
						const fullJob = this.store.get(job.id)
						if (!fullJob) throw new Error("Tool job not found")
						return this.run(fullJob, abort.signal)
					})
					.finally(() => {
						this.release(job)
						this.active.delete(job.id)
						if (!this.stopped)
							void this.tick().catch((e: unknown) =>
								console.error("Tool queue dispatch failed:", errorMessage(e)),
							)
					})
				this.active.set(job.id, { abort, promise, coordinator })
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
	private async run(job: ToolJob, signal: AbortSignal): Promise<void> {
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
				const result = await this.backend.poll(job, signal)
				if (result)
					this.store.finish(
						job.id,
						resultJobStatus(result, this.store.getMetadata(job.id)?.cancelRequested === true),
						result,
					)
				else this.nextPoll.set(job.id, Date.now() + 1000)
				return
			}
			signal.throwIfAborted()
			const result = await this.backend.execute(job, signal)
			const external = result.ok ? (this.backend.track?.(job, result) ?? []) : []
			if (external.length) this.store.pending(job.id, external, result)
			else
				this.store.finish(
					job.id,
					resultJobStatus(result, this.store.getMetadata(job.id)?.cancelRequested === true),
					result,
				)
		} catch (error) {
			if (job.status === "pending" && signal.aborted) return
			if (
				job.name === "run_playbook" &&
				signal.reason instanceof RuntimeShutdownError &&
				!this.store.getMetadata(job.id)?.cancelRequested
			)
				return
			this.store.finish(job.id, signal.aborted ? "cancelled" : "failed", { ok: false, text: errorMessage(error) })
		}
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
		if (this.store.db.open)
			for (const job of this.store.listMetadata())
				for (const key of job.resources) if (resourceOwners.get(key) === job.id) resourceOwners.delete(key)
	}
}
