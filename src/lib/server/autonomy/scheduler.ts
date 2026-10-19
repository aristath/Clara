import { errorMessage } from "@clara/shared"
import { AutonomyScheduleStore, scheduleKey, type AutonomyScope, type AutonomySchedule } from "./schedule"

export interface ScheduledScope extends AutonomyScope {
	fallbackMs: number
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
	private order = 0
	private served = new Map<string, number>()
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
		let retry = false
		const waiting: { scope: ScheduledScope; at: number }[] = []
		for (const scope of scopes) {
			let row = this.deps.store.ensure(scope, scope.fallbackMs, Date.now())
			if (row.cycle) {
				const finished = this.deps.completed(scope, row.cycle)
				if (finished === null) {
					retry = true
					continue
				}
				row = this.deps.store.complete(scope, scope.fallbackMs, finished)
			}
			waiting.push({ scope, at: row.nextWakeAt! })
		}
		waiting.sort(
			(a, b) =>
				a.at - b.at ||
				(this.served.get(scheduleKey(a.scope)) ?? 0) - (this.served.get(scheduleKey(b.scope)) ?? 0),
		)
		for (const { scope, at } of waiting) {
			if (at > Date.now()) continue
			if (this.deps.busy(scope)) {
				retry = true
				continue
			}
			this.served.set(scheduleKey(scope), ++this.order)
			try {
				const result = await this.deps.run(scope)
				if (!result.ran) {
					if (this.deps.busy(scope)) retry = true
					else this.deps.store.defer(scope, scope.fallbackMs, Date.now())
				} else {
					const row = this.deps.store.read(scope)
					if (row?.cycle) {
						const finished = this.deps.completed(scope, row.cycle)
						if (finished !== null) this.deps.store.complete(scope, scope.fallbackMs, finished)
					}
				}
			} catch (error) {
				console.error("Autonomy cycle failed:", errorMessage(error))
				if (!this.deps.store.read(scope)?.cycle) this.deps.store.defer(scope, scope.fallbackMs, Date.now())
			}
			// Yield between cycles, including zero rest, so foreground I/O can run.
			this.arm(retry ? 1000 : 0)
			return
		}
		const next = waiting.map(({ at }) => at).filter((at) => at > Date.now())
		this.arm(Math.min(retry ? 1000 : 60_000, ...next.map((at) => at - Date.now())))
	}
}
