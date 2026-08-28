import { errorMessage } from "@clara/shared"
import {
	datePartsToEpochMs,
	nextRecurrenceOccurrence,
	previousRecurrenceOccurrence,
	type JsonObject,
} from "$lib/server/events/store"
import { evaluateAutomationEvent, type AutomationEvent, type AutomationEvaluationResult } from "./evaluator"
import { getAutomationStore, type AutomationRule, type AutomationStore } from "./store"

type SchedulerTimer = ReturnType<typeof setTimeout>

export interface AutomationSchedulerDependencies {
	store: AutomationStore
	now: () => number
	evaluate: (event: AutomationEvent) => Promise<AutomationEvaluationResult>
	setTimer: (callback: () => void, delayMs: number) => SchedulerTimer
	clearTimer: (timer: SchedulerTimer) => void
	catchupMs: number
	maxRescanMs: number
	onError: (message: string) => void
}

export interface AutomationScheduler {
	start(): Promise<void>
	stop(): void
	reschedule(): Promise<void>
	scanNow(): Promise<void>
}

interface ScheduledOccurrence {
	rule: AutomationRule
	epochMs: number
	at: JsonObject
}

const DEFAULT_CATCHUP_MS = 24 * 60 * 60_000
const DEFAULT_MAX_RESCAN_MS = 60 * 60_000
const MAX_TIMER_DELAY_MS = 2_147_000_000

export function createAutomationScheduler(input: Partial<AutomationSchedulerDependencies> = {}): AutomationScheduler {
	const deps = schedulerDependencies(input)
	let active = false
	let scanning = false
	let rescanRequested = false
	let timer: SchedulerTimer | null = null

	function clearScheduledTimer(): void {
		if (!timer) return
		deps.clearTimer(timer)
		timer = null
	}

	function arm(nextEpochMs: number | null, now: number): void {
		if (!active) return
		clearScheduledTimer()
		const untilNext = nextEpochMs === null ? deps.maxRescanMs : Math.max(1, nextEpochMs - now)
		const delay = Math.min(untilNext, deps.maxRescanMs, MAX_TIMER_DELAY_MS)
		timer = deps.setTimer(() => void scan(), delay)
		timer.unref?.()
	}

	async function scan(): Promise<void> {
		if (!active) return
		if (scanning) {
			rescanRequested = true
			return
		}
		scanning = true
		clearScheduledTimer()
		try {
			const now = validNow(deps.now())
			const schedule = collectSchedule(deps.store, now, deps.catchupMs, deps.onError)
			arm(schedule.nextEpochMs, now)
			const results = await Promise.allSettled(
				schedule.due.map((occurrence) => deps.evaluate(timeEvent(occurrence))),
			)
			for (const result of results) {
				if (result.status === "rejected")
					deps.onError(`Automation time event failed: ${errorMessage(result.reason)}`)
			}
		} catch (cause) {
			deps.onError(`Automation scheduler scan failed: ${errorMessage(cause)}`)
			arm(null, deps.now())
		} finally {
			scanning = false
			if (rescanRequested && active) {
				rescanRequested = false
				await scan()
			}
		}
	}

	return {
		async start() {
			if (active) return
			active = true
			await scan()
		},
		stop() {
			active = false
			rescanRequested = false
			clearScheduledTimer()
		},
		async reschedule() {
			if (!active) return
			if (scanning) {
				rescanRequested = true
				return
			}
			await scan()
		},
		async scanNow() {
			await scan()
		},
	}
}

let defaultScheduler: AutomationScheduler | null = null

export function startAutomationScheduler(): void {
	defaultScheduler ??= createAutomationScheduler()
	void defaultScheduler.start()
}

export function stopAutomationScheduler(): void {
	defaultScheduler?.stop()
	defaultScheduler = null
}

export function requestAutomationReschedule(): void {
	if (!defaultScheduler) return
	void defaultScheduler.reschedule()
}

function collectSchedule(
	store: AutomationStore,
	now: number,
	catchupMs: number,
	onError: (message: string) => void,
): { due: ScheduledOccurrence[]; nextEpochMs: number | null } {
	const due: ScheduledOccurrence[] = []
	let nextEpochMs: number | null = null
	for (const rule of store.listRules({ archived: false })) {
		if (!rule.enabled || rule.trigger.kind !== "time") continue
		try {
			const occurrence = timeRuleSchedule(rule, now, catchupMs)
			if (occurrence.due) due.push(occurrence.due)
			if (occurrence.nextEpochMs !== null && (nextEpochMs === null || occurrence.nextEpochMs < nextEpochMs)) {
				nextEpochMs = occurrence.nextEpochMs
			}
		} catch (cause) {
			onError(`Automation schedule invalid for ${rule.name}: ${errorMessage(cause)}`)
		}
	}
	return { due, nextEpochMs }
}

function timeRuleSchedule(
	rule: AutomationRule,
	now: number,
	catchupMs: number,
): { due: ScheduledOccurrence | null; nextEpochMs: number | null } {
	const at = plainObject(rule.trigger.at, "automation_time_invalid")
	const recurrence = rule.trigger.recurrence
	if (!recurrence) {
		const epochMs = datePartsToEpochMs(at, "automation time")
		return {
			due: epochMs <= now && epochMs >= now - catchupMs ? { rule, epochMs, at } : null,
			nextEpochMs: epochMs > now ? epochMs : null,
		}
	}
	const recurrenceRule = plainObject(recurrence, "automation_recurrence_invalid")
	const previous = previousRecurrenceOccurrence(at, recurrenceRule, now, true)
	const next = nextRecurrenceOccurrence(at, recurrenceRule, now, false)
	return {
		due:
			previous && previous.epochMs >= now - catchupMs
				? { rule, epochMs: previous.epochMs, at: previous.at }
				: null,
		nextEpochMs: next?.epochMs ?? null,
	}
}

function timeEvent(occurrence: ScheduledOccurrence): AutomationEvent {
	return {
		id: `time:${occurrence.epochMs}`,
		kind: "time",
		occurredAt: occurrence.epochMs,
		targetRuleId: occurrence.rule.id,
		payload: {
			source: "core_scheduler",
			scheduledFor: occurrence.epochMs,
			at: occurrence.at,
		},
	}
}

function schedulerDependencies(input: Partial<AutomationSchedulerDependencies>): AutomationSchedulerDependencies {
	return {
		store: input.store ?? getAutomationStore(),
		now: input.now ?? (() => Date.now()),
		evaluate: input.evaluate ?? ((event) => evaluateAutomationEvent(event)),
		setTimer: input.setTimer ?? ((callback, delay) => setTimeout(callback, delay)),
		clearTimer: input.clearTimer ?? ((handle) => clearTimeout(handle)),
		catchupMs: boundedDuration(input.catchupMs ?? envDuration("CLARA_AUTOMATION_CATCHUP_MS", DEFAULT_CATCHUP_MS)),
		maxRescanMs: boundedDuration(
			input.maxRescanMs ?? envDuration("CLARA_AUTOMATION_RESCAN_MS", DEFAULT_MAX_RESCAN_MS),
		),
		onError: input.onError ?? ((message) => console.error(`[automations] ${message}`)),
	}
}

function envDuration(name: string, fallback: number): number {
	const raw = process.env[name]
	if (!raw) return fallback
	const parsed = Number(raw)
	return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback
}

function boundedDuration(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_DELAY_MS) {
		throw new Error("automation_scheduler_duration_invalid")
	}
	return value
}

function validNow(value: number): number {
	if (!Number.isSafeInteger(value) || value < 0) throw new Error("automation_scheduler_time_invalid")
	return value
}

function plainObject(value: unknown, error: string): JsonObject {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error)
	return value as JsonObject
}
