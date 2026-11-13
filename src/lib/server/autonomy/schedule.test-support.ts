import type { AutonomyKind } from "../../../../apps/clara-ui/src/browser/index.js"
import { userDataDir, sanitizeUserId } from "../core/users"
import { conversationStateQuery } from "../chat/state-engine.ts"

export interface AutonomyScope {
	kind: AutonomyKind
	userId: string
	topic?: string
}
export interface AutonomySchedule {
	nextWakeAt: number | null
	completedAt: number | null
	lastRestMinutes: number | null
	cycle: { runId: string; startedAt: number; requests: { id: string; minutes: number }[] } | null
}
export function restMinutes(value: unknown): number {
	return conversationStateQuery("rest", { value })
}
/** Existing public interface; records and transitions belong to the native owner. */
export class AutonomyScheduleStore {
	constructor(private readonly directory: (userId: string) => string = userDataDir) {}
	private query<T>(command: string, scope: AutonomyScope, fields: Record<string, unknown> = {}): T {
		return conversationStateQuery("schedule", {
			command,
			scope,
			directory: this.directory(scope.userId),
			...fields,
		})
	}
	read(scope: AutonomyScope): AutonomySchedule | null {
		return this.query("read", scope)
	}
	ensure(scope: AutonomyScope, intervalMs: number, now: number): AutonomySchedule {
		return this.query("ensure", scope, { intervalMs, now })
	}
	begin(scope: AutonomyScope, runId: string, now: number): void {
		this.query("begin", scope, { runId, now })
	}
	request(scope: AutonomyScope, runId: string, id: string, value: unknown): number {
		return this.query("request", scope, { runId, id, minutes: value })
	}
	complete(scope: AutonomyScope, intervalMs: number, completedAt: number): AutonomySchedule {
		return this.query("complete", scope, { intervalMs, now: completedAt })
	}
	defer(scope: AutonomyScope, intervalMs: number, now: number): void {
		this.query("defer", scope, { intervalMs, now })
	}
	observe<S extends AutonomyScope & { intervalMs: number }>(scopes: S[], now: number): ScheduleObservation<S>[] {
		return conversationStateQuery("observe", {
			entries: scopes.map((scope) => ({
				scope,
				directory: this.directory(scope.userId),
				canonicalUserId: sanitizeUserId(scope.userId),
			})),
			now,
		})
	}
	plan<S extends AutonomyScope & { intervalMs: number }>(
		entries: ScheduleObservation<S>[],
		fairness: unknown,
		now: number,
	): SchedulePlan<S> {
		return conversationStateQuery("plan", { entries, fairness, now })
	}
	settle<S extends AutonomyScope>(entry: ScheduleObservation<S>, outcome: Record<string, unknown>): number {
		return conversationStateQuery("settle", { entry, ...outcome })
	}
}
export interface ScheduleObservation<S extends AutonomyScope> {
	scope: S
	directory: string
	canonicalUserId: string
	record: AutonomySchedule | null
	observeBusy?: boolean
	error?: string
	busy?: boolean
	completedAt?: number | null
}
export interface SchedulePlan<S extends AutonomyScope> {
	entry: ScheduleObservation<S> | null
	delay: number
	fairness: unknown
	errors: { scope: S; error: string }[]
}
export const autonomySchedules = new AutonomyScheduleStore()
