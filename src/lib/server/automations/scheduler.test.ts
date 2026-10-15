import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { createEventStore, type EventHandle } from "$lib/server/events/store"
import { createTodoStore, type TodoHandle } from "$lib/server/todos/store"
import { linkClaraEventToPhoneCalendar } from "$lib/server/phone-calendar/sync"
import { configurePhoneCalendars } from "$lib/server/phone-calendar/store"
import { type AutomationStore } from "./store"
import { createAutomationScheduler, type AutomationScheduler } from "./scheduler"
import type { AutomationEvent } from "./evaluator"
import { claimAutomationLocalExecution } from "./local-grants"

const RULE_ID = "11111111-1111-4111-8111-111111111111"
let db: DatabaseType
let store: AutomationStore
let todos: TodoHandle
let calendar: EventHandle
let scheduler: AutomationScheduler
let events: AutomationEvent[]

describe("automation time scheduler", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		db = createUserStateDb(":memory:").db
		store = createAutomationStore(db)
		todos = createTodoStore(":memory:")
		calendar = createEventStore(":memory:")
		events = []
	})

	afterEach(() => {
		scheduler?.stop()
		db.close()
		todos.close()
		calendar.close()
		vi.useRealTimers()
	})

	it("arms the nearest one-off wall time exactly and emits one targeted stable event", async () => {
		const now = Date.UTC(2026, 7, 28, 9)
		vi.setSystemTime(now)
		store.createRule({
			id: RULE_ID,
			name: "Ten seconds",
			trigger: {
				kind: "time",
				at: { year: 2026, month: 8, day: 28, hour: 9, minute: 0, second: 10, timeZone: "UTC" },
			},
			action: { kind: "record" },
			authority: "observation",
		})
		scheduler = createAutomationScheduler({ store, todos, calendar, emit: capture })
		await scheduler.start()
		expect(events).toEqual([])
		expect(vi.getTimerCount()).toBe(1)

		await vi.advanceTimersByTimeAsync(10_000)
		expect(events).toEqual([
			{
				id: `time:${RULE_ID}:${now + 10_000}`,
				kind: "time",
				occurredAt: now + 10_000,
				targetRuleId: RULE_ID,
				payload: {
					source: "core_scheduler",
					scheduledFor: now + 10_000,
					at: {
						year: 2026,
						month: 8,
						day: 28,
						hour: 9,
						minute: 0,
						second: 10,
						timeZone: "UTC",
					},
				},
			},
		])
	})

	it("does not schedule a time rule while Android owns its current revision", async () => {
		const now = Date.UTC(2026, 7, 28, 9)
		vi.setSystemTime(now)
		const delegated = store.createRule({
			id: RULE_ID,
			name: "Phone-owned reminder",
			devicePubkey: "phone-a",
			trigger: {
				kind: "time",
				at: { year: 2026, month: 8, day: 28, hour: 9, minute: 0, second: 10, timeZone: "UTC" },
			},
			action: { kind: "notify", title: "Time", body: "Locally delivered" },
			authority: "execution",
		})
		claimAutomationLocalExecution(
			{ id: delegated.id, expected_revision: delegated.revision },
			"phone-a",
			store,
			now,
			"55555555-5555-4555-8555-555555555555",
		)
		scheduler = createAutomationScheduler({ store, todos, calendar, emit: capture })
		await scheduler.start()
		vi.setSystemTime(now + 10_000)
		await scheduler.scanNow()
		expect(events).toEqual([])
	})

	it("catches up only the latest missed recurrence and preserves local time across DST", async () => {
		const now = Date.UTC(2026, 2, 30, 6, 5)
		vi.setSystemTime(now)
		store.createRule({
			id: RULE_ID,
			name: "Athens morning",
			trigger: {
				kind: "time",
				at: { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
				recurrence: { "@type": "RecurrenceRule", frequency: "daily" },
			},
			action: { kind: "record" },
			authority: "observation",
		})
		scheduler = createAutomationScheduler({ store, todos, calendar, emit: capture })
		await scheduler.start()
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			id: `time:${RULE_ID}:${Date.UTC(2026, 2, 30, 6)}`,
			occurredAt: Date.UTC(2026, 2, 30, 6),
			payload: { at: { day: 30, hour: 9, timeZone: "Europe/Athens" } },
		})
	})

	it("does not replay stale one-offs and ignores disabled or non-time rules", async () => {
		const now = Date.UTC(2026, 7, 28, 12)
		vi.setSystemTime(now)
		store.createRule({
			id: RULE_ID,
			name: "Old",
			trigger: { kind: "time", at: { year: 2026, month: 8, day: 20, hour: 9, timeZone: "UTC" } },
			action: { kind: "record" },
			authority: "observation",
		})
		store.createRule({
			id: "22222222-2222-4222-8222-222222222222",
			name: "Disabled",
			enabled: false,
			trigger: { kind: "time", at: { year: 2026, month: 8, day: 28, hour: 11, timeZone: "UTC" } },
			action: { kind: "record" },
			authority: "observation",
		})
		store.createRule({
			id: "33333333-3333-4333-8333-333333333333",
			name: "Chat",
			trigger: { kind: "clara", eventTypes: ["chat.finished"] },
			action: { kind: "record" },
			authority: "observation",
		})
		scheduler = createAutomationScheduler({ store, todos, calendar, emit: capture })
		await scheduler.start()
		expect(events).toEqual([])
	})

	it("emits a targeted Todo due event at the configured lead time and applies filters", async () => {
		const now = Date.UTC(2026, 7, 28, 9)
		vi.setSystemTime(now)
		store.createRule({
			id: RULE_ID,
			name: "Calls due",
			trigger: { kind: "todo", event: "due", minutesBefore: 30, tags: ["calls"] },
			action: { kind: "record" },
			authority: "observation",
		})
		const matched = todos.createItem({
			title: "Call dentist",
			description: "Confirm appointment",
			tags: ["Calls", "health"],
			dueAt: { year: 2026, month: 8, day: 28, hour: 9, minute: 30, timeZone: "UTC" },
		})
		todos.createItem({
			title: "Buy milk",
			tags: ["errands"],
			dueAt: { year: 2026, month: 8, day: 28, hour: 9, minute: 30, timeZone: "UTC" },
		})

		scheduler = createAutomationScheduler({ store, todos, calendar, emit: capture })
		await scheduler.start()
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			id: `todo-due:${RULE_ID}:${matched.id}:${now + 30 * 60_000}:30`,
			kind: "todo",
			occurredAt: now,
			targetRuleId: RULE_ID,
			payload: {
				event: "due",
				minutesBefore: 30,
				todoId: matched.id,
				title: "Call dentist",
				tags: ["Calls", "health"],
				dueFor: now + 30 * 60_000,
				scheduledFor: now,
			},
		})
	})

	it("emits only the latest missed recurring calendar start with provider and device scope", async () => {
		const now = Date.UTC(2026, 2, 29, 5, 45)
		vi.setSystemTime(now)
		const item = calendar.createItem({
			title: "Dentist appointment",
			description: "Cleaning",
			metadata: { location: "Athens clinic" },
			at: { year: 2026, month: 3, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		})
		configurePhoneCalendars(
			"phone-a",
			[
				{
					provider_calendar_id: "10",
					account_name: "user-1@example.invalid",
					account_type: "com.google",
					owner_account: "user-1@example.invalid",
					display_name: "Work",
					color: null,
					access_level: 700,
					is_primary: true,
					time_zone: "Europe/Athens",
					writable: true,
					selected: true,
				},
			],
			1_000,
			db,
		)
		linkClaraEventToPhoneCalendar(
			{ devicePubkey: "phone-a", providerCalendarId: "10", eventId: item.id },
			1_000,
			db,
			calendar,
		)
		store.createRule({
			id: RULE_ID,
			name: "Dentist starting",
			devicePubkey: "phone-a",
			trigger: {
				kind: "calendar",
				event: "starting",
				minutesBefore: 15,
				query: "dentist",
				calendarIds: ["10"],
			},
			action: { kind: "record" },
			authority: "observation",
		})

		scheduler = createAutomationScheduler({ store, todos, calendar, emit: capture })
		await scheduler.start()
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			id: `calendar-start:${RULE_ID}:${item.id}:${Date.UTC(2026, 2, 29, 6)}:15`,
			kind: "calendar",
			occurredAt: now,
			targetRuleId: RULE_ID,
			devicePubkey: "phone-a",
			payload: {
				event: "starting",
				minutesBefore: 15,
				eventId: item.id,
				calendarId: "10",
				title: "Dentist appointment",
				location: "Athens clinic",
				startsAt: Date.UTC(2026, 2, 29, 6),
				scheduledFor: now,
				source: "android_calendar",
			},
		})
	})

	it("persists scheduled events durably and wakes after Todo timing changes", async () => {
		const now = Date.UTC(2026, 7, 28, 9)
		vi.setSystemTime(now)
		store.createRule({
			id: RULE_ID,
			name: "Immediate Todo",
			trigger: { kind: "todo", event: "due", minutesBefore: 0 },
			action: { kind: "record" },
			authority: "observation",
		})
		const onError = vi.fn()
		scheduler = createAutomationScheduler({ store, todos, calendar, onError })
		await scheduler.start()

		const item = todos.createItem({
			title: "Soon",
			dueAt: { year: 2026, month: 8, day: 28, hour: 9, minute: 0, second: 5, timeZone: "UTC" },
		})
		await vi.advanceTimersByTimeAsync(0)
		expect(todos.outbox.pending(now)).toMatchObject([
			{ event: { kind: "todo", payload: { event: "created", todoId: item.id } } },
		])

		await vi.advanceTimersByTimeAsync(5_000)
		const pending = todos.outbox.pending(now + 5_000).map((entry) => entry.event)
		expect(pending).toHaveLength(2)
		expect(pending[1]).toMatchObject({
			id: `todo-due:${RULE_ID}:${item.id}:${now + 5_000}:0`,
			kind: "todo",
			occurredAt: now + 5_000,
			targetRuleId: RULE_ID,
		})

		todos.updateItem(item.id, { title: "Soon, renamed" })
		await vi.advanceTimersByTimeAsync(0)
		expect(
			todos.outbox.pending(now + 5_000).filter((entry) => entry.event.id.startsWith("todo-due:")),
		).toHaveLength(1)
		expect(onError).not.toHaveBeenCalled()
	})

	it("persists calendar reminders in the file outbox and deduplicates rescheduling", async () => {
		const now = Date.UTC(2026, 7, 28, 9)
		vi.setSystemTime(now)
		const item = calendar.createItem({
			title: "Meeting",
			at: { year: 2026, month: 8, day: 28, hour: 9, second: 5, timeZone: "UTC" },
		})
		store.createRule({
			id: RULE_ID,
			name: "Calendar reminder",
			trigger: { kind: "calendar", event: "starting", minutesBefore: 0 },
			action: { kind: "record" },
			authority: "observation",
		})
		scheduler = createAutomationScheduler({ store, todos, calendar })
		await scheduler.start()
		await vi.advanceTimersByTimeAsync(5000)
		const reminder = calendar.outbox
			.pending(now + 5000)
			.filter((entry) => entry.event.id.startsWith("calendar-start:"))
		expect(reminder).toHaveLength(1)
		expect(reminder[0].event).toMatchObject({
			kind: "calendar",
			targetRuleId: RULE_ID,
			payload: { event: "starting", eventId: item.id },
		})
		await scheduler.reschedule()
		expect(
			calendar.outbox.pending(now + 5000).filter((entry) => entry.event.id.startsWith("calendar-start:")),
		).toHaveLength(1)
	})
	it("rescans immediately after a rule change and caps distant timers", async () => {
		const now = Date.UTC(2026, 7, 28, 9)
		vi.setSystemTime(now)
		const delays: number[] = []
		const setTimer = vi.fn((callback: () => void, delayMs: number) => {
			delays.push(delayMs)
			return setTimeout(callback, delayMs)
		})
		scheduler = createAutomationScheduler({ store, todos, calendar, emit: capture, setTimer, maxRescanMs: 60_000 })
		await scheduler.start()
		expect(delays.at(-1)).toBe(60_000)

		store.createRule({
			id: RULE_ID,
			name: "Soon",
			trigger: {
				kind: "time",
				at: { year: 2026, month: 8, day: 28, hour: 9, minute: 0, second: 5, timeZone: "UTC" },
			},
			action: { kind: "record" },
			authority: "observation",
		})
		await scheduler.reschedule()
		expect(delays.at(-1)).toBe(5_000)
	})

	function capture(event: AutomationEvent): void {
		events.push(event)
		if (!event.targetRuleId) throw new Error("expected targeted scheduled event")
	}
})
