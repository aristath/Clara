import { testAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
	enqueueAutomationEvent,
	hasAutomationEvent,
	markAutomationEventDelivered,
	markAutomationEventFailed,
	nextAutomationEventAttemptAt,
	pendingAutomationEvents,
} from "./event-outbox"
import type { AutomationEvent } from "./evaluator"

let store: ReturnType<typeof testAutomationStore>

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
		store = testAutomationStore()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it("enqueues canonically, rejects id collisions, and acknowledges once", () => {
		expect(hasAutomationEvent(store, event().id)).toBe(false)
		expect(enqueueAutomationEvent(store, event({ payload: { todoId: 1, event: "created" } }), 1_000)).toBe(true)
		expect(hasAutomationEvent(store, event().id)).toBe(true)
		expect(enqueueAutomationEvent(store, event({ payload: { event: "created", todoId: 1 } }), 1_000)).toBe(false)
		expect(() =>
			enqueueAutomationEvent(store, event({ payload: { event: "completed", todoId: 1 } }), 1_000),
		).toThrow("automation_event_id_conflict")
		expect(pendingAutomationEvents(store, 1_000)).toMatchObject([
			{ event: { id: event().id, kind: "todo" }, attempts: 0, nextAttemptAt: 1_000 },
		])
		expect(markAutomationEventDelivered(store, event().id, 2_000)).toBe(true)
		expect(markAutomationEventDelivered(store, event().id, 2_001)).toBe(false)
		expect(pendingAutomationEvents(store, 3_000)).toEqual([])
	})

	it("backs off failures and retries them after restart-safe due time", () => {
		enqueueAutomationEvent(store, event(), 1_000)
		expect(markAutomationEventFailed(store, event().id, "temporary", 1_000)).toBe(2_000)
		expect(pendingAutomationEvents(store, 1_999)).toEqual([])
		expect(nextAutomationEventAttemptAt(store)).toBe(2_000)
		expect(pendingAutomationEvents(store, 2_000)).toMatchObject([{ attempts: 1, lastError: "temporary" }])
	})
})
