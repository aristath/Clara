import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createEventStore } from "../events/store"
import { createUserStateDb } from "$lib/server/core/user-db"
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
		db = createUserStateDb(":memory:").db
	})

	afterEach(async () => {
		await dispatcher?.stop()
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

	it("dispatches and acknowledges file-backed calendar events through the same worker", async () => {
		const calendar = createEventStore(":memory:")
		try {
			calendar.createItem({ title: "Calendar event", at: { year: 2026, month: 10, day: 15 } })
			const evaluate = vi.fn(() => Promise.resolve({ eventId: "calendar:test", matchedRuleIds: [], runs: [] }))
			dispatcher = createAutomationEventDispatcher({
				sources: () => [{ name: "calendar", outbox: calendar.outbox }],
				evaluate,
				reconcileCommands: () => ({ expired: 0, settled: 0 }),
			})
			await dispatcher.start()
			expect(evaluate).toHaveBeenCalledTimes(1)
			expect(calendar.outbox.pending()).toEqual([])
			await dispatcher.drainNow()
			expect(evaluate).toHaveBeenCalledTimes(1)
		} finally {
			await dispatcher?.stop()
			calendar.close()
		}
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

	it.each([false, true])(
		"drains the active evaluation and its durable outcome on stop (failure: %s)",
		async (fail) => {
			enqueueAutomationEvent(db, event(), 1_000)
			enqueueAutomationEvent(db, event({ id: "todo:22222222-2222-4222-8222-222222222222" }), 1_000)
			let release!: () => void
			const evaluate = vi.fn(async (input: AutomationEvent) => {
				await new Promise<void>((resolve) => {
					release = resolve
				})
				if (fail) throw new Error("evaluation failed")
				return { eventId: input.id, matchedRuleIds: [], runs: [] }
			})
			dispatcher = createAutomationEventDispatcher({
				sources: () => [{ name: "test", db }],
				evaluate,
				now: () => 1_000,
				onError: vi.fn(),
				reconcileCommands: () => ({ expired: 0, settled: 0 }),
			})
			const started = dispatcher.start()
			await vi.waitFor(() => expect(evaluate).toHaveBeenCalledOnce())
			let stopped = false
			const stopping = dispatcher.stop().then(() => {
				stopped = true
			})
			await Promise.resolve()
			expect(stopped).toBe(false)
			expect(pendingAutomationEvents(db, 1_000)).toHaveLength(2)
			release()
			await Promise.all([started, stopping])
			expect(stopped).toBe(true)
			expect(evaluate).toHaveBeenCalledOnce()
			expect(
				db
					.prepare(
						"SELECT delivered_at, attempts, last_error FROM automation_event_outbox WHERE event_id = ?",
					)
					.get(event().id),
			).toEqual(
				fail
					? { delivered_at: null, attempts: 1, last_error: "evaluation failed" }
					: { delivered_at: 1_000, attempts: 0, last_error: null },
			)
			expect(pendingAutomationEvents(db, 1_000)).toHaveLength(1)
			expect(vi.getTimerCount()).toBe(0)
		},
	)
})
