import { jobResourceStateAvailable } from "./files"
import { JobStorageError } from "./records"
import { RuntimeShutdownError } from "../../core/shutdown"
import { errorMessage } from "@clara/shared"
import type { ToolResult } from "../types"
import { ToolJobStore, terminalJobStatuses, type ToolJob, type ToolJobMetadata, type ExternalJob } from "./store"
import { jobOutcome, normalizeOutcome } from "./outcome"
import { jobPolicy, jobFacts, type JobRuntimeFacts } from "./runtime-policy"

export interface JobBackend {
	runtimeFacts?(): JobRuntimeFacts
	execute(job: ToolJob, signal: AbortSignal): Promise<string | ToolResult>
	track?(job: ToolJob, result: ToolResult): ExternalJob[]
	poll?(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null>
	cancelExternal?(job: ToolJob): Promise<void>
	deliver?(job: ToolJobMetadata): Promise<void | boolean>
}

// Host resources are shared across profile executors, not just across one chat.
const resourceOwners = new Map<string, { id: string; root: string }>()

export class ToolJobExecutor {
	private cancellations = new Map<string, Promise<ToolJob>>()
	private active = new Map<
		string,
		{ abort: AbortController; promise: Promise<void>; coordinator: boolean; finished?: boolean }
	>()
	private stopped = false
	private failuresRecovered = false
	private readonly delays = jobPolicy<{ poll: number; storage: number; wait: number }>("delays", null)
	private pumping?: Promise<void>
	private delivered = new Set<string>()
	private nextPoll = new Map<string, number>()
	constructor(
		readonly store: ToolJobStore,
		private backend: JobBackend,
		private concurrency = 8,
	) {}

	private decide<T>(command: string, jobs: ToolJobMetadata[], fields: Record<string, unknown> = {}): T {
		return jobPolicy(command, { jobs, ...fields }, this.backend.runtimeFacts?.())
	}
	restoreReservations(): void {
		const plan = this.decide<{ reservations: Record<string, string> }>(
			"recover",
			this.store.listMetadata(["pending"]),
		)
		for (const [key, id] of Object.entries(plan.reservations))
			resourceOwners.set(key, { id, root: this.store.root })
	}
	async recover(dispatch = true): Promise<void> {
		this.store.pruneFinished()
		if (!this.failuresRecovered) {
			this.store.recoverFailures()
			this.failuresRecovered = true
		}
		const jobs = this.store.listMetadata(["running", "pending"])
		const plan = this.decide<{
			interrupted: { index: number; resume: boolean }[]
			reservations: Record<string, string>
		}>("recover", jobs, { active: Object.fromEntries([...this.active.keys()].map((id) => [id, true])) })
		for (const step of plan.interrupted) {
			const job = jobs[step.index]
			try {
				this.store.files.request("recoverJob", job.id, step.resume)
			} catch (error) {
				console.error(`Tool job ${job.id} recovery will retry:`, errorMessage(error))
			}
		}
		for (const [key, id] of Object.entries(plan.reservations))
			resourceOwners.set(key, { id, root: this.store.root })
		if (dispatch) await this.tick()
	}

	async tick(): Promise<void> {
		if (this.stopped || this.pumping) return
		let pumped!: () => void
		this.pumping = new Promise<void>((resolve) => {
			pumped = resolve
		})
		try {
			const plan = this.store.files.request<{
				slots: number
				ready: {
					job: ToolJobMetadata
					admission: unknown
					coordinator?: boolean
					cancel?: boolean
					error?: string
				}[]
				reservations: Record<string, string>
				expired: string[]
			}>(
				"runtimePlan",
				{
					active: Object.fromEntries(
						[...this.active].map(([id, value]) => [id, value.coordinator || value.finished === true]),
					),
					polls: Object.fromEntries(this.nextPoll),
					now: Date.now(),
					concurrency: this.concurrency,
				},
				jobFacts(this.backend.runtimeFacts?.()),
			)
			const resourcesAvailable = jobResourceStateAvailable()
			for (const id of plan.expired) this.nextPoll.delete(id)
			for (const [key, id] of Object.entries(plan.reservations))
				resourceOwners.set(key, { id, root: this.store.root })
			for (const step of plan.ready) {
				const job = step.job
				try {
					if (step.error) throw new JobStorageError(step.error)
					if (step.cancel) {
						this.store.finish(job.id, "cancelled", {
							ok: false,
							text: "Tool job cancelled before execution.",
						})
						continue
					}
					const coordinator = step.coordinator === true
					if (!coordinator && !plan.slots) continue
					const admission = step.admission
					if (!admission) continue
					const abort = new AbortController()
					let admitted = false
					let acknowledge!: () => void
					const acknowledged = new Promise<void>((resolve) => {
						acknowledge = resolve
					})
					// Register the pre-effect claim before publication; recovery must not
					// reinterpret a lost acknowledgement as an interrupted callback.
					const promise = acknowledged
						.then(async () => {
							if (!admitted) return
							let fullJob: ToolJob
							try {
								const saved = this.store.get(job.id)
								if (!saved) throw new JobStorageError("Tool job unavailable")
								fullJob = saved
							} catch (error) {
								const entry = this.active.get(job.id)
								if (entry) entry.finished = true
								console.error("Tool job payload read will retry before execution:", errorMessage(error))
								this.nextPoll.set(job.id, Date.now() + this.delays.storage)
								if (job.status === "queued") await this.save(() => this.store.requeue(job.id))
								return
							}
							return this.run(fullJob, abort.signal)
						})
						.finally(async () => {
							const entry = this.active.get(job.id)
							if (entry?.promise === promise) entry.finished = true
							if (admitted) await this.save(() => this.release(job))
							if (this.active.get(job.id)?.promise === promise) this.active.delete(job.id)
							if (!this.stopped && admitted)
								void this.tick().catch((e: unknown) =>
									console.error("Tool queue dispatch failed:", errorMessage(e)),
								)
						})
					this.active.set(job.id, { abort, promise, coordinator })
					const claim = (available = resourcesAvailable) => {
						admitted = this.store.files.request(
							"schedule",
							job,
							Object.fromEntries([...resourceOwners].map(([key, owner]) => [key, owner.id])),
							admission,
							available,
						)
						if (admitted && job.status === "queued")
							for (const key of job.resources)
								resourceOwners.set(key, { id: job.id, root: this.store.root })
					}
					try {
						claim()
						if (admitted && !coordinator) plan.slots--
						if (!admitted) this.active.delete(job.id)
						acknowledge()
					} catch {
						if (!coordinator) plan.slots--
						void this.save(() => claim(jobResourceStateAvailable())).then(acknowledge)
					}
				} catch (error) {
					console.error(`Tool job ${job.id} scheduling will retry:`, errorMessage(error))
				}
			}
			this.store.pruneFinished()
			if (this.backend.deliver)
				for (const job of this.store.undelivered()) {
					if (this.stopped) break
					if (this.active.has(job.id) || this.delivered.has(job.id)) continue
					try {
						if ((await this.backend.deliver(job)) !== false) this.delivered.add(job.id)
					} catch (error) {
						// Delivery is retryable; execution is not. A saved image must never
						// be regenerated because its chat projection failed.
						console.error("Tool result delivery failed:", errorMessage(error))
					}
				}
			for (const id of this.delivered) {
				try {
					this.markDelivered(id)
				} catch (error) {
					console.error("Tool delivery acknowledgement will retry:", errorMessage(error))
				}
			}
		} finally {
			this.pumping = undefined
			pumped()
		}
	}
	private markDelivered(id: string): void {
		this.store.markDelivered(id)
		this.delivered.delete(id)
	}
	private release(job: ToolJobMetadata): void {
		const plan = this.store.files.request<{ clearPoll: boolean; hold: boolean }>(
			"release",
			job.id,
			jobFacts(this.backend.runtimeFacts?.()),
		)
		if (plan.clearPoll) this.nextPoll.delete(job.id)
		if (plan.hold) return
		for (const key of job.resources) {
			const owner = resourceOwners.get(key)
			if (owner?.id === job.id && owner.root === this.store.root) resourceOwners.delete(key)
		}
	}
	private async save<T>(write: () => T): Promise<T> {
		for (;;) {
			try {
				return write()
			} catch (error) {
				console.error("Tool job outcome save will retry without repeating execution:", errorMessage(error))
				await new Promise<void>((resolve) => setTimeout(resolve, this.delays.storage))
			}
		}
	}
	async acknowledgeFailure(id: string): Promise<void> {
		await this.save(() => {
			const event = this.store.files.get(id)?.event
			if (event?.kind === "failure") this.store.dismissFailure(event.id)
		})
	}
	private async run(job: ToolJob, signal: AbortSignal): Promise<void> {
		let raw: string | ToolResult
		const active = this.active.get(job.id)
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
				if (active) active.finished = true
				if (polled) await this.save(() => this.store.complete(job.id, polled))
				else this.nextPoll.set(job.id, Date.now() + this.delays.poll)
				return
			}
			signal.throwIfAborted()
			raw = await this.backend.execute(job, signal)
			if (active) active.finished = true
		} catch (error) {
			if (active) active.finished = true
			const plan = await this.save(() =>
				this.decide<{
					action: "keep" | "retry" | "finish"
					requeue?: boolean
					retryAt: number
					status: "succeeded" | "failed" | "cancelled" | "unknown"
					result: ToolResult
				}>("error", [job], {
					storage: error instanceof JobStorageError,
					aborted: signal.aborted,
					shutdown: signal.reason instanceof RuntimeShutdownError,
					cancelRequested: this.store.getMetadata(job.id)?.cancelRequested === true,
					outcomeUnknown:
						error instanceof Error &&
						(error as Error & { outcomeUnknown?: boolean }).outcomeUnknown === true,
					message: errorMessage(error),
					now: Date.now(),
				}),
			)
			if (plan.action === "keep") return
			if (plan.action === "retry") {
				if (plan.requeue) await this.save(() => this.store.requeue(job.id))
				this.nextPoll.set(job.id, plan.retryAt)
				return
			}
			await this.save(() => this.store.finish(job.id, plan.status, plan.result))
			return
		}
		// Once execution returned, retry only persistence. Never send a completed action through execute again.
		const { result, external } = await this.save(() => {
			if (!this.backend.track) return jobOutcome(job, raw)
			const result = typeof raw === "string" ? normalizeOutcome(raw) : raw
			return { result, external: result.ok ? (this.backend.track?.(job, result) ?? []) : [] }
		})
		if (external.length) await this.save(() => this.store.pending(job.id, external, result))
		else await this.save(() => this.store.complete(job.id, result))
	}

	async wait(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<ToolJob> {
		signal?.throwIfAborted()
		return new Promise<ToolJob>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined
			let stopped = false
			const cleanup = () => {
				stopped = true
				if (timer) clearTimeout(timer)
				unsubscribe()
				signal?.removeEventListener("abort", abort)
			}
			const done = (job: ToolJob) => {
				cleanup()
				resolve(job)
			}
			const fail = (error: unknown) => {
				cleanup()
				reject(error instanceof Error ? error : new Error(String(error)))
			}
			const abort = () => fail(signal?.reason ?? new Error("Waiting cancelled"))
			const unsubscribe = this.store.onCompletion(id, done)
			const started = Date.now()
			const poll = async () => {
				if (stopped) return
				try {
					const job = this.store.getMetadata(id)
					if (!job)
						throw new Error(
							"Tool job is no longer pending; its output belongs to the caller or media library",
						)
					if (terminalJobStatuses.includes(job.status)) {
						done(this.store.get(id)!)
						return
					}
					if (timeoutMs !== undefined && Date.now() - started >= timeoutMs)
						throw new Error("Tool job is still running; waiting timed out. Do not submit a duplicate.")
					await this.tick()
				} catch (error) {
					if (!(error instanceof JobStorageError)) {
						fail(error)
						return
					}
					if (timeoutMs !== undefined && Date.now() - started >= timeoutMs) {
						fail(new Error("Tool job is still running; waiting timed out. Do not submit a duplicate."))
						return
					}
				}
				if (!stopped) timer = setTimeout(() => void poll(), this.delays.wait)
			}
			signal?.addEventListener("abort", abort, { once: true })
			void poll()
		})
	}
	cancel(id: string): Promise<ToolJob> {
		const pending = this.cancellations.get(id)
		if (pending) return pending
		const work = this.cancelJob(id)
		this.cancellations.set(id, work)
		const forget = () => this.cancellations.delete(id)
		void work.then(forget, forget)
		return work
	}
	private async cancelJob(id: string): Promise<ToolJob> {
		const job = this.store.get(id)
		const initial = jobPolicy<{ action: "done" | "notice" | "cancel"; result?: ToolJob }>("cancel", { job })
		if (initial.action === "done") return job!
		if (initial.action === "notice") {
			const event = this.store.files.get(id)?.event
			if (event) this.store.dismissFailure(event.id)
			return initial.result!
		}
		if (!job) throw new Error("Tool job not found")
		let completed: ToolJob | undefined
		const unsubscribe = this.store.onCompletion(id, (job) => {
			completed = job
		})
		try {
			this.store.requestCancellation(id)
			this.active.get(id)?.abort.abort()
			if (job.external.length) await this.backend.cancelExternal?.(job)
			// A running handler may be uninterruptible. Preserve its reported outcome
			// rather than falsely claiming that an external side effect was undone.
			const active = this.active.get(id)
			if (active) await active.promise
			const current = this.store.get(id) ?? completed
			const plan = jobPolicy<{ late: ExternalJob[]; poll: boolean; finish: boolean }>("cancel", {
				phase: "after",
				job: current,
				previous: job,
				canPoll: !!this.backend.poll,
			})
			if (plan.late.length && current) await this.backend.cancelExternal?.({ ...current, external: plan.late })
			if (plan.poll && current) {
				const outcome = await this.backend.poll!(current, new AbortController().signal)
				if (outcome) await this.save(() => this.store.complete(id, outcome))
			} else if (plan.finish) this.store.finish(id, "cancelled", { ok: false, text: "Tool job cancelled." })
			const result = this.store.get(id) ?? completed ?? current
			this.release(result!)
			return result!
		} finally {
			unsubscribe()
		}
	}
	async shutdown(): Promise<void> {
		this.stopped = true
		for (const item of this.active.values()) item.abort.abort(new RuntimeShutdownError())
		await Promise.allSettled([...this.active.values()].map((item) => item.promise))
		await this.pumping
		await this.save(() => {
			for (const id of this.delivered) this.markDelivered(id)
		})
		for (const [key, owner] of resourceOwners) if (owner.root === this.store.root) resourceOwners.delete(key)
	}
}
