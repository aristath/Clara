import type { AutomationEvent } from "./evaluator"
import { forAutomationUsers } from "./users"
import { errorMessage } from "@clara/shared"
import { getTodoHandle, type TodoHandle } from "$lib/server/todos/store"
import { getEventHandle, type EventHandle } from "$lib/server/events/store"
import { enqueueAutomationEvent, hasAutomationEvent } from "./event-outbox"
import { subscribeAutomationScheduleRefresh } from "./reschedule-signal"
import { getAutomationStore, type AutomationStore } from "./store"

type SchedulerTimer = ReturnType<typeof setTimeout>

export interface AutomationSchedulerDependencies {
	store: AutomationStore
	todos: TodoHandle
	calendar: EventHandle
	now: () => number
	emit: (event: AutomationEvent) => void | Promise<void>
	subscribeRefresh: (listener: () => void) => () => void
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

interface ScheduledEvent {
	event: AutomationEvent
	epochMs: number
}

const DEFAULT_CATCHUP_MS = 24 * 60 * 60_000
const DEFAULT_MAX_RESCAN_MS = 60 * 60_000
const MAX_TIMER_DELAY_MS = 2_147_000_000

export function createAutomationScheduler(input: Partial<AutomationSchedulerDependencies> = {}): AutomationScheduler {
	const deps = schedulerDependencies(input)
	let active = false
	let scanning = false
	let scanFinished = Promise.resolve()
	let rescanRequested = false
	let timer: SchedulerTimer | null = null
	let unsubscribeRefresh: (() => void) | null = null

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
			await scanFinished
			return
		}
		scanning = true
		let finishScan!: () => void
		scanFinished = new Promise<void>((resolve) => {
			finishScan = resolve
		})
		clearScheduledTimer()
		try {
			const now = validNow(deps.now())
			const schedule = await collectSchedule(deps, now)
			if (!active) return
			arm(schedule.nextEpochMs, now)
			const results = await Promise.allSettled(
				schedule.due.map((occurrence) => Promise.resolve().then(() => deps.emit(occurrence.event))),
			)
			for (const result of results) {
				if (result.status === "rejected")
					deps.onError(`Scheduled automation event failed: ${errorMessage(result.reason)}`)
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
			finishScan()
		}
	}

	return {
		async start() {
			if (active) return
			active = true
			unsubscribeRefresh = deps.subscribeRefresh(() => void scan())
			await scan()
		},
		stop() {
			active = false
			rescanRequested = false
			unsubscribeRefresh?.()
			unsubscribeRefresh = null
			clearScheduledTimer()
		},
		async reschedule() {
			if (!active) return
			await scan()
		},
		async scanNow() {
			await scan()
		},
	}
}

const schedulers = new Map<string, AutomationScheduler>()
let refreshTimer: ReturnType<typeof setInterval> | null = null
let unsubscribeUsers: (() => void) | null = null
function refreshSchedulers() {
	forAutomationUsers((store) => {
		let scheduler = schedulers.get(store.userId)
		if (!scheduler) {
			scheduler = createAutomationScheduler({ store })
			schedulers.set(store.userId, scheduler)
			void scheduler.start()
		}
		return scheduler
	})
}
export function startAutomationScheduler(): void {
	if (refreshTimer) return
	refreshSchedulers()
	refreshTimer = setInterval(refreshSchedulers, 30_000)
	refreshTimer.unref()
	unsubscribeUsers = subscribeAutomationScheduleRefresh(refreshSchedulers)
}
export function stopAutomationScheduler(): void {
	if (refreshTimer) clearInterval(refreshTimer)
	refreshTimer = null
	unsubscribeUsers?.()
	unsubscribeUsers = null
	for (const scheduler of schedulers.values()) scheduler.stop()
	schedulers.clear()
}
export function requestAutomationReschedule(): void {
	refreshSchedulers()
	for (const scheduler of schedulers.values()) void scheduler.reschedule()
}

async function collectSchedule(
	deps: AutomationSchedulerDependencies,
	now: number,
): Promise<{ due: ScheduledEvent[]; nextEpochMs: number | null }> {
	const result = await deps.store.files.queryAsync<{
		due: ScheduledEvent[]
		nextEpochMs: number | null
		warnings: string[]
	}>("schedule", {
		now,
		catchupMs: deps.catchupMs,
		maxRescanMs: deps.maxRescanMs,
		todosDirectory: deps.todos.root,
		eventsDirectory: deps.calendar.files.root,
		eventHandle: deps.calendar.files.handle,
	})
	for (const warning of result.warnings) deps.onError(warning)
	return result
}

function schedulerDependencies(input: Partial<AutomationSchedulerDependencies>): AutomationSchedulerDependencies {
	const store = input.store ?? getAutomationStore()
	const todos = input.todos ?? getTodoHandle()
	const calendar = input.calendar ?? getEventHandle()
	const now = input.now ?? (() => Date.now())
	return {
		store,
		todos,
		calendar,
		now,
		emit:
			input.emit ??
			((event) => {
				if (event.kind === "todo") {
					if (todos.outbox.has(event.id)) return
					todos.outbox.enqueue(event, validNow(now()))
					return
				}
				if (event.kind === "calendar") {
					if (!calendar.outbox.has(event.id)) calendar.outbox.enqueue(event, validNow(now()))
					return
				}
				const targetDb = store
				if (hasAutomationEvent(targetDb, event.id)) return
				enqueueAutomationEvent(targetDb, event, validNow(now()))
			}),
		subscribeRefresh: input.subscribeRefresh ?? subscribeAutomationScheduleRefresh,
		setTimer: input.setTimer ?? ((callback, delay) => setTimeout(callback, delay)),
		clearTimer: input.clearTimer ?? ((handle) => clearTimeout(handle)),
		catchupMs: boundedDuration(input.catchupMs ?? DEFAULT_CATCHUP_MS),
		maxRescanMs: boundedDuration(input.maxRescanMs ?? DEFAULT_MAX_RESCAN_MS),
		onError: input.onError ?? ((message) => console.error(`[automations] ${message}`)),
	}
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
