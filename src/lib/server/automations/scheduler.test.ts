import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createSessionsDb } from "$lib/server/core/user-db"
import { createAutomationStore, type AutomationStore } from "./store"
import { createAutomationScheduler, type AutomationScheduler } from "./scheduler"
import type { AutomationEvent, AutomationEvaluationResult } from "./evaluator"

const RULE_ID = "11111111-1111-4111-8111-111111111111"
let db: DatabaseType
let store: AutomationStore
let scheduler: AutomationScheduler
let events: AutomationEvent[]

describe("automation time scheduler", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		db = createSessionsDb(":memory:").db
		store = createAutomationStore(db)
		events = []
	})

	afterEach(() => {
		scheduler?.stop()
		db.close()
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
		scheduler = createAutomationScheduler({ store, evaluate: capture })
		await scheduler.start()
		expect(events).toEqual([])
		expect(vi.getTimerCount()).toBe(1)

		await vi.advanceTimersByTimeAsync(10_000)
		expect(events).toEqual([
			{
				id: `time:${now + 10_000}`,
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
		scheduler = createAutomationScheduler({ store, evaluate: capture })
		await scheduler.start()
		expect(events).toHaveLength(1)
		expect(events[0]).toMatchObject({
			id: `time:${Date.UTC(2026, 2, 30, 6)}`,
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
		scheduler = createAutomationScheduler({ store, evaluate: capture })
		await scheduler.start()
		expect(events).toEqual([])
	})

	it("rescans immediately after a rule change and caps distant timers", async () => {
		const now = Date.UTC(2026, 7, 28, 9)
		vi.setSystemTime(now)
		const delays: number[] = []
		const setTimer = vi.fn((callback: () => void, delayMs: number) => {
			delays.push(delayMs)
			return setTimeout(callback, delayMs)
		})
		scheduler = createAutomationScheduler({ store, evaluate: capture, setTimer, maxRescanMs: 60_000 })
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

	function capture(event: AutomationEvent): Promise<AutomationEvaluationResult> {
		events.push(event)
		if (!event.targetRuleId) throw new Error("expected targeted time event")
		return Promise.resolve({ eventId: event.id, matchedRuleIds: [event.targetRuleId], runs: [] })
	}
})
