import { errorMessage } from "@clara/shared"
import { AutonomyScheduleStore, type AutonomyScope, type AutonomySchedule } from "./schedule"

export interface ScheduledScope extends AutonomyScope {
	intervalMs: number
	minIdleMs?: number
}
interface SchedulerDependencies {
	store: AutonomyScheduleStore
	scopes: () => Promise<ScheduledScope[]>
	busy: (scope: ScheduledScope) => boolean
	run: (scope: ScheduledScope) => Promise<{ ran: boolean }>
	/** null while ordinary chat/job recovery still has work; otherwise its completion time. */
	completed: (scope: ScheduledScope, cycle: NonNullable<AutonomySchedule["cycle"]>) => number | null
}

/** A single one-shot timer; due sessions share the existing serial autonomy lane. */
export class AutonomyScheduler {
	private timer?: ReturnType<typeof setTimeout>
	private active?: Promise<void>
	private stopped = true
	private fairness: unknown
	constructor(private readonly deps: SchedulerDependencies) {}
	start(): void {
		this.stopped = false
		this.reload()
	}
	reload(): void {
		if (this.timer) clearTimeout(this.timer)
		if (!this.stopped && !this.active) this.arm(0)
	}
	async stop(): Promise<void> {
		this.stopped = true
		if (this.timer) clearTimeout(this.timer)
		await this.active
	}
	private arm(delay: number): void {
		if (this.stopped) return
		this.timer = setTimeout(
			() => {
				this.active = this.pump()
					.catch((error: unknown) => {
						console.error("Autonomy scheduling failed:", errorMessage(error))
						this.arm(1000)
					})
					.finally(() => {
						this.active = undefined
					})
			},
			Math.max(0, delay),
		)
		this.timer.unref?.()
	}
	private async pump(): Promise<void> {
		const scopes = await this.deps.scopes()
		if (this.stopped) return
		const observations = this.deps.store.observe(scopes, Date.now()).map((entry) => {
			if (entry.error) return entry
			try {
				const completedAt = entry.record?.cycle
					? this.deps.completed(entry.scope, entry.record.cycle)
					: undefined
				return {
					...entry,
					completedAt,
					...(entry.observeBusy && completedAt !== null ? { busy: this.deps.busy(entry.scope) } : {}),
				}
			} catch (error) {
				return { ...entry, error: errorMessage(error) }
			}
		})
		const plan = this.deps.store.plan(observations, this.fairness, Date.now())
		this.fairness = plan.fairness
		for (const failure of plan.errors)
			console.error("Autonomy scope deferred", failure.scope, errorMessage(failure.error))
		let delay = plan.delay
		if (plan.entry) {
			const scope = plan.entry.scope
			let result = { ran: false },
				failed = false
			try {
				result = await this.deps.run(scope)
			} catch (error) {
				failed = true
				console.error("Autonomy cycle failed:", errorMessage(error))
			}
			const row = this.deps.store.read(scope)
			delay = this.deps.store.settle(plan.entry, {
				delay,
				ran: result.ran,
				failed,
				busy: !failed && !result.ran && this.deps.busy(scope),
				completedAt: result.ran && row?.cycle ? this.deps.completed(scope, row.cycle) : null,
				expectedRunId: row?.cycle?.runId,
				now: Date.now(),
			})
		}
		// Native planning yields after one cycle; Core owns only the actual timer.
		this.arm(delay)
	}
}
