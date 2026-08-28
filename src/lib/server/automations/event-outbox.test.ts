import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createSessionsDb } from "$lib/server/core/user-db"
import { createAutomationEventDispatcher, type AutomationEventDispatcher } from "./dispatcher"
import {
	enqueueAutomationEvent,
	hasAutomationEvent,
	markAutomationEventDelivered,
	markAutomationEventFailed,
	nextAutomationEventAttemptAt,
	pendingAutomationEvents,
} from "./event-outbox"
import type { AutomationEvent } from "./evaluator"

let db: DatabaseType
let dispatcher: AutomationEventDispatcher

function event(overrides: Partial<AutomationEvent> = {}): AutomationEvent {
	return {
		id: "todo:11111111-1111-4111-8111-111111111111",
		kind: "todo",
		occurredAt: 1_000,
		payload: { event: "created", todoId: 1 },
		...overrides,
	}
}

describe("durable automation event outbox", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(1_000)
		db = createSessionsDb(":memory:").db
	})

	afterEach(() => {
		dispatcher?.stop()
		db.close()
		vi.useRealTimers()
	})

	it("enqueues canonically, rejects id collisions, and acknowledges once", () => {
		expect(hasAutomationEvent(db, event().id)).toBe(false)
		expect(enqueueAutomationEvent(db, event({ payload: { todoId: 1, event: "created" } }), 1_000)).toBe(true)
		expect(hasAutomationEvent(db, event().id)).toBe(true)
		expect(enqueueAutomationEvent(db, event({ payload: { event: "created", todoId: 1 } }), 1_000)).toBe(false)
		expect(() => enqueueAutomationEvent(db, event({ payload: { event: "completed", todoId: 1 } }), 1_000)).toThrow(
			"automation_event_id_conflict",
		)
		expect(pendingAutomationEvents(db, 1_000)).toMatchObject([
			{ event: { id: event().id, kind: "todo" }, attempts: 0, nextAttemptAt: 1_000 },
		])
		expect(markAutomationEventDelivered(db, event().id, 2_000)).toBe(true)
		expect(markAutomationEventDelivered(db, event().id, 2_001)).toBe(false)
		expect(pendingAutomationEvents(db, 3_000)).toEqual([])
	})

	it("backs off failures and retries them after restart-safe due time", () => {
		enqueueAutomationEvent(db, event(), 1_000)
		expect(markAutomationEventFailed(db, event().id, "temporary", 1_000)).toBe(2_000)
		expect(pendingAutomationEvents(db, 1_999)).toEqual([])
		expect(nextAutomationEventAttemptAt(db)).toBe(2_000)
		expect(pendingAutomationEvents(db, 2_000)).toMatchObject([{ attempts: 1, lastError: "temporary" }])
	})

	it("dispatches in order, records a failure, and wakes for the successful retry", async () => {
		enqueueAutomationEvent(db, event(), 1_000)
		const received: string[] = []
		let fail = true
		const reconcileCommands = vi.fn(() => ({ expired: 0, settled: 0 }))
		dispatcher = createAutomationEventDispatcher({
			sources: () => [{ name: "test", db }],
			evaluate: (input) => {
				received.push(input.id)
				if (fail) return Promise.reject(new Error("Core unavailable"))
				return Promise.resolve({ eventId: input.id, matchedRuleIds: [], runs: [] })
			},
			onError: vi.fn(),
			reconcileCommands,
		})
		await dispatcher.start()
		expect(reconcileCommands).toHaveBeenCalledWith(1_000)
		expect(received).toEqual([event().id])
		expect(pendingAutomationEvents(db, 1_999)).toEqual([])

		fail = false
		await vi.advanceTimersByTimeAsync(1_000)
		expect(received).toEqual([event().id, event().id])
		expect(pendingAutomationEvents(db, 3_000)).toEqual([])
	})
})
