import { topicKey } from "./topics"
import { join } from "node:path"
import type { AutonomyKind } from "@clara/shared"
import { userDataDir } from "../core/users"
import { readChatRecord, writeChatRecord } from "../chat/file-records"
import { normalizeNumber } from "../tools/argument-normalization"
import { autonomySessionId } from "./sessions"

export interface AutonomyScope {
	kind: AutonomyKind
	userId: string
	topic?: string
}
export interface AutonomySchedule {
	nextWakeAt: number | null
	completedAt: number | null
	lastRestMinutes: number | null
	cycle: {
		runId: string
		startedAt: number
		requests: { id: string; minutes: number }[]
	} | null
}

export function restMinutes(value: unknown): number {
	const number = normalizeNumber(value)
	return typeof number === "number" && Number.isFinite(number) ? Math.min(480, Math.max(0, number)) : 5
}

/** One atomic record per existing autonomy session. No second job or transcript store. */
export class AutonomyScheduleStore {
	constructor(private readonly directory: (userId: string) => string = userDataDir) {}
	private path(scope: AutonomyScope) {
		if (scope.topic !== undefined && scope.kind !== "generic")
			throw new Error("Only generic autonomy has subconscious topics")
		const name = scope.topic === undefined ? scope.kind : `topic-${topicKey(scope.topic)}`
		return join(this.directory(scope.userId), "autonomy", `${name}.json`)
	}
	read(scope: AutonomyScope): AutonomySchedule | null {
		const row = readChatRecord<AutonomySchedule>(this.path(scope))
		const timestamp = (value: unknown) => value === null || (Number.isSafeInteger(value) && Number(value) >= 0)
		const minutes = (value: unknown) =>
			typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 480
		if (
			row &&
			(!timestamp(row.nextWakeAt) ||
				!timestamp(row.completedAt) ||
				!(row.lastRestMinutes === null || minutes(row.lastRestMinutes)) ||
				(row.cycle === null
					? row.nextWakeAt === null
					: !row.cycle ||
						typeof row.cycle.runId !== "string" ||
						!Number.isSafeInteger(row.cycle.startedAt) ||
						!Array.isArray(row.cycle.requests) ||
						!row.cycle.requests.every((r) => typeof r?.id === "string" && minutes(r.minutes))))
		)
			throw new Error("Autonomy schedule is unreadable; it has not been replaced")
		return row
	}
	private save(scope: AutonomyScope, row: AutonomySchedule): AutonomySchedule {
		writeChatRecord(this.path(scope), row)
		return row
	}
	ensure(scope: AutonomyScope, intervalMs: number, now: number): AutonomySchedule {
		const existing = this.read(scope)
		if (existing) {
			if (!existing.cycle && existing.completedAt !== null) {
				const nextWakeAt = Math.max(existing.nextWakeAt!, existing.completedAt + intervalMs)
				if (nextWakeAt !== existing.nextWakeAt) return this.save(scope, { ...existing, nextWakeAt })
			}
			return existing
		}
		return this.save(scope, {
			nextWakeAt: scope.topic === undefined ? now + intervalMs : now,
			completedAt: null,
			lastRestMinutes: null,
			cycle: null,
		})
	}
	begin(scope: AutonomyScope, runId: string, now: number): void {
		const row = this.read(scope)
		if (row?.cycle) throw new Error("An autonomy cycle is already in progress")
		this.save(scope, {
			nextWakeAt: null,
			completedAt: row?.completedAt ?? null,
			lastRestMinutes: row?.lastRestMinutes ?? null,
			cycle: { runId, startedAt: now, requests: [] },
		})
	}
	request(scope: AutonomyScope, runId: string, id: string, value: unknown): number {
		const row = this.read(scope)
		if (row?.cycle?.runId !== runId) throw new Error("Rest can only be chosen during the current autonomous cycle")
		const previous = row.cycle.requests.find((request) => request.id === id)
		if (previous) return previous.minutes
		const minutes = restMinutes(value)
		row.cycle.requests.push({ id, minutes })
		this.save(scope, row)
		return minutes
	}
	complete(scope: AutonomyScope, intervalMs: number, completedAt: number): AutonomySchedule {
		const row = this.read(scope)
		if (!row?.cycle) throw new Error("No autonomous cycle to complete")
		const minutes = row.cycle.requests.at(-1)?.minutes ?? null
		return this.save(scope, {
			nextWakeAt: completedAt + Math.max(intervalMs, Math.round((minutes ?? 0) * 60_000)),
			completedAt,
			lastRestMinutes: minutes,
			cycle: null,
		})
	}
	defer(scope: AutonomyScope, intervalMs: number, now: number): void {
		const row = this.ensure(scope, intervalMs, now)
		if (!row.cycle) this.save(scope, { ...row, nextWakeAt: now + intervalMs })
	}
}

export const autonomySchedules = new AutonomyScheduleStore()
export const scheduleKey = (scope: AutonomyScope) =>
	`${scope.userId}:${autonomySessionId(scope.kind, scope.userId, scope.topic)}`
