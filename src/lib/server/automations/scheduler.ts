import { forAutomationUsers } from "./users"
import { automationPhoneDatabase } from "./phone-store"
import { errorMessage } from "@clara/shared"
import { getTodoHandle, type TodoHandle, type TodoItem } from "$lib/server/todos/store"
import {
	datePartsToEpochMs,
	eventStartEpochMs,
	getEventHandle,
	nextRecurrenceOccurrence,
	previousRecurrenceOccurrence,
	type EventHandle,
	type EventOccurrence,
	type JsonObject,
} from "$lib/server/events/store"
import { automationRuleMatches, type AutomationEvent } from "./evaluator"
import { enqueueAutomationEvent, hasAutomationEvent } from "./event-outbox"
import { subscribeAutomationScheduleRefresh } from "./reschedule-signal"
import { getAutomationStore, type AutomationRule, type AutomationStore } from "./store"
import { activeAutomationLocalGrant } from "./local-grants"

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
			return
		}
		scanning = true
		clearScheduledTimer()
		try {
			const now = validNow(deps.now())
			const schedule = collectSchedule(deps, now)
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

function collectSchedule(
	deps: AutomationSchedulerDependencies,
	now: number,
): { due: ScheduledEvent[]; nextEpochMs: number | null } {
	const due: ScheduledEvent[] = []
	let nextEpochMs: number | null = null
	for (const meta of deps.store.files.metadata("rules", true)) {
		try {
			const rule = deps.store.getRule(meta.id)
			if (!rule) continue
			if (activeAutomationLocalGrant(deps.store, rule)) continue
			const schedule =
				rule.trigger.kind === "time"
					? timeRuleSchedule(rule, now, deps.catchupMs)
					: rule.trigger.kind === "todo" && rule.trigger.event === "due"
						? todoRuleSchedule(rule, deps.todos, now, deps.catchupMs)
						: rule.trigger.kind === "calendar" && rule.trigger.event === "starting"
							? calendarRuleSchedule(rule, deps, now)
							: null
			if (!schedule) continue
			due.push(...schedule.due)
			nextEpochMs = earlier(nextEpochMs, schedule.nextEpochMs)
		} catch (cause) {
			deps.onError(`Automation schedule invalid for ${meta.id}: ${errorMessage(cause)}`)
			nextEpochMs = earlier(nextEpochMs, now + 3000)
		}
	}
	return { due, nextEpochMs }
}

function timeRuleSchedule(
	rule: AutomationRule,
	now: number,
	catchupMs: number,
): { due: ScheduledEvent[]; nextEpochMs: number | null } {
	const at = plainObject(rule.trigger.at, "automation_time_invalid")
	const recurrence = rule.trigger.recurrence
	if (!recurrence) {
		const epochMs = datePartsToEpochMs(at, "automation time")
		return {
			due: epochMs <= now && epochMs >= now - catchupMs ? [{ epochMs, event: timeEvent(rule, epochMs, at) }] : [],
			nextEpochMs: epochMs > now ? epochMs : null,
		}
	}
	const recurrenceRule = plainObject(recurrence, "automation_recurrence_invalid")
	const previous = previousRecurrenceOccurrence(at, recurrenceRule, now, true)
	const next = nextRecurrenceOccurrence(at, recurrenceRule, now, false)
	return {
		due:
			previous && previous.epochMs >= now - catchupMs
				? [{ epochMs: previous.epochMs, event: timeEvent(rule, previous.epochMs, previous.at) }]
				: [],
		nextEpochMs: next?.epochMs ?? null,
	}
}

function todoRuleSchedule(
	rule: AutomationRule,
	todos: TodoHandle,
	now: number,
	catchupMs: number,
): { due: ScheduledEvent[]; nextEpochMs: number | null } {
	const minutesBefore = triggerLeadMinutes(rule)
	const leadMs = minutesBefore * 60_000
	const due: ScheduledEvent[] = []
	let nextEpochMs: number | null = null
	for (const item of todos.queryItems({ done: false })) {
		if (!item.dueAt) continue
		const dueEpochMs = datePartsToEpochMs(item.dueAt, "todo due_at")
		const epochMs = dueEpochMs - leadMs
		if (epochMs < 0) continue
		const event = todoDueEvent(rule, item, epochMs, dueEpochMs, minutesBefore)
		if (!automationRuleMatches(rule, event)) continue
		if (epochMs <= now && epochMs >= now - catchupMs) due.push({ event, epochMs })
		else if (epochMs > now) nextEpochMs = earlier(nextEpochMs, epochMs)
	}
	return { due, nextEpochMs }
}

function calendarRuleSchedule(
	rule: AutomationRule,
	deps: AutomationSchedulerDependencies,
	now: number,
): { due: ScheduledEvent[]; nextEpochMs: number | null } {
	const minutesBefore = triggerLeadMinutes(rule)
	const leadMs = minutesBefore * 60_000
	const earliestStart = Math.max(0, now - deps.catchupMs + leadMs)
	const latestStart = now + deps.maxRescanMs + leadMs
	const projected = deps.calendar.queryOccurrences({
		from: utcDateParts(earliestStart),
		to: utcDateParts(latestStart),
		limit: 100_000,
	})
	if (projected.truncated) deps.onError(`Automation calendar scan was truncated for ${rule.name}`)
	const latestDueByItem = new Map<number, ScheduledEvent>()
	let nextEpochMs: number | null = null
	for (const occurrence of projected.occurrences) {
		const startEpochMs = eventStartEpochMs(occurrence.at)
		const epochMs = startEpochMs - leadMs
		if (epochMs < 0) continue
		const event = matchingCalendarEvent(rule, occurrence, deps.store, epochMs, startEpochMs, minutesBefore)
		if (!event) continue
		if (epochMs <= now && epochMs >= now - deps.catchupMs) {
			const current = latestDueByItem.get(occurrence.itemId)
			if (!current || epochMs > current.epochMs) latestDueByItem.set(occurrence.itemId, { event, epochMs })
		} else if (epochMs > now) nextEpochMs = earlier(nextEpochMs, epochMs)
	}
	return { due: [...latestDueByItem.values()], nextEpochMs }
}

function timeEvent(rule: AutomationRule, epochMs: number, at: JsonObject): AutomationEvent {
	return {
		id: `time:${rule.id}:${epochMs}`,
		kind: "time",
		occurredAt: epochMs,
		targetRuleId: rule.id,
		payload: {
			source: "core_scheduler",
			scheduledFor: epochMs,
			at,
		},
	}
}

function todoDueEvent(
	rule: AutomationRule,
	item: TodoItem,
	epochMs: number,
	dueEpochMs: number,
	minutesBefore: number,
): AutomationEvent {
	return {
		id: `todo-due:${rule.id}:${item.id}:${dueEpochMs}:${minutesBefore}`,
		kind: "todo",
		occurredAt: epochMs,
		targetRuleId: rule.id,
		payload: {
			event: "due",
			minutesBefore,
			todoId: item.id,
			title: item.title,
			description: item.description,
			priority: item.priority,
			tags: item.tags,
			dependencyIds: item.dependencyIds,
			dueAt: item.dueAt,
			dueFor: dueEpochMs,
			scheduledFor: epochMs,
			source: "core_scheduler",
		},
	}
}

interface CalendarEventContext {
	calendarId: string
	devicePubkey?: string
}

function matchingCalendarEvent(
	rule: AutomationRule,
	occurrence: EventOccurrence,
	store: AutomationStore,
	epochMs: number,
	startEpochMs: number,
	minutesBefore: number,
): AutomationEvent | null {
	for (const context of calendarEventContexts(rule, occurrence.itemId, store)) {
		const event: AutomationEvent = {
			id: `calendar-start:${rule.id}:${occurrence.itemId}:${startEpochMs}:${minutesBefore}`,
			kind: "calendar",
			occurredAt: epochMs,
			targetRuleId: rule.id,
			...(context.devicePubkey ? { devicePubkey: context.devicePubkey } : {}),
			payload: {
				event: "starting",
				minutesBefore,
				eventId: occurrence.itemId,
				calendarId: context.calendarId,
				title: occurrence.title,
				description: occurrence.description,
				allDay: occurrence.allDay,
				at: occurrence.at,
				seriesAt: occurrence.seriesAt,
				duration: occurrence.duration,
				location: typeof occurrence.metadata.location === "string" ? occurrence.metadata.location : null,
				startsAt: startEpochMs,
				scheduledFor: epochMs,
				source: context.devicePubkey ? "android_calendar" : "core_scheduler",
			},
		}
		if (automationRuleMatches(rule, event)) return event
	}
	return null
}

function calendarEventContexts(rule: AutomationRule, itemId: number, store: AutomationStore): CalendarEventContext[] {
	const links = automationPhoneDatabase(store)
		.prepare(
			`SELECT l.device_pubkey, l.provider_calendar_id
			 FROM phone_calendar_links l
			 JOIN phone_calendars c
			   ON c.device_pubkey = l.device_pubkey
			  AND c.provider_calendar_id = l.provider_calendar_id
			 WHERE l.entity_type = 'event' AND l.entity_id = ?
			   AND l.state <> 'pending_delete' AND c.available = 1 AND c.selected = 1
			 ORDER BY l.device_pubkey, l.provider_calendar_id`,
		)
		.all(itemId) as { device_pubkey: string; provider_calendar_id: string }[]
	const calendarIds = Array.isArray(rule.trigger.calendarIds)
		? rule.trigger.calendarIds.filter((value): value is string => typeof value === "string")
		: []
	const accepts = (calendarId: string) =>
		calendarIds.length === 0 ||
		calendarIds.some((candidate) => candidate.toLocaleLowerCase() === calendarId.toLocaleLowerCase())
	const linkContexts = links
		.filter((link) => !rule.devicePubkey || link.device_pubkey === rule.devicePubkey)
		.filter((link) => accepts(link.provider_calendar_id))
		.map((link) => ({ calendarId: link.provider_calendar_id, devicePubkey: link.device_pubkey }))
	if (calendarIds.length > 0) return [...linkContexts, ...(accepts("clara") ? [{ calendarId: "clara" }] : [])]
	return rule.devicePubkey && linkContexts.length
		? [...linkContexts, { calendarId: "clara" }]
		: [{ calendarId: "clara" }]
}

function triggerLeadMinutes(rule: AutomationRule): number {
	const value = rule.trigger.minutesBefore
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function utcDateParts(epochMs: number): JsonObject {
	const date = new Date(epochMs)
	return {
		year: date.getUTCFullYear(),
		month: date.getUTCMonth() + 1,
		day: date.getUTCDate(),
		hour: date.getUTCHours(),
		minute: date.getUTCMinutes(),
		second: date.getUTCSeconds(),
		timeZone: "UTC",
	}
}

function earlier(current: number | null, candidate: number | null): number | null {
	if (candidate === null) return current
	return current === null || candidate < current ? candidate : current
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
