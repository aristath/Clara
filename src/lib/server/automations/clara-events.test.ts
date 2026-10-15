import { testAutomationStore } from "$lib/server/automations/test-support"
import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { emitActivity, resetActivityForTests } from "$lib/server/observability/activity"
import { createClaraAutomationEventBridge, type ClaraAutomationEventBridge } from "./clara-events"
import { pendingAutomationEvents } from "./event-outbox"
import { type AutomationStore } from "./store"

const RULE_ID = "11111111-1111-4111-8111-111111111111"

describe("Clara automation activity bridge", () => {
	let db: DatabaseType
	let store: AutomationStore
	let bridge: ClaraAutomationEventBridge

	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(Date.UTC(2026, 7, 28, 9))
		resetActivityForTests()
		db = createUserStateDb(":memory:").db
		store = createAutomationStore(db)
	})

	afterEach(async () => {
		await bridge?.stop()
		db.close()
		resetActivityForTests()
		vi.useRealTimers()
	})

	it("persists only activity types consumed by an enabled Clara rule", () => {
		bridge = createClaraAutomationEventBridge({ store })
		bridge.start()
		emitActivity({ type: "chat.finished", runId: "ignored-before-rule" })

		store.createRule(
			{
				id: RULE_ID,
				name: "Chat completion",
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				action: { kind: "record" },
				authority: "observation",
			},
			1_000,
		)
		emitActivity({ type: "system.heartbeat", status: "ok" })
		const matched = emitActivity({ type: "chat.finished", runId: "run-1", status: "done" })

		const events = pendingAutomationEvents(testAutomationStore(db), Date.now()).map((entry) => entry.event)
		expect(events).toEqual([
			{
				id: `clara:${matched.ts}:${matched.seq}`,
				kind: "clara",
				occurredAt: Date.parse(matched.ts),
				payload: {
					type: "chat.finished",
					ts: matched.ts,
					runId: "run-1",
					status: "done",
					eventType: "chat.finished",
					activitySeq: matched.seq,
				},
			},
		])

		void bridge.stop()
		emitActivity({ type: "chat.finished", runId: "after-stop" })
		expect(pendingAutomationEvents(testAutomationStore(db), Date.now())).toHaveLength(1)
	})

	it("reports an outbox failure without losing its activity subscription", async () => {
		store.createRule(
			{
				id: RULE_ID,
				name: "Chat completion",
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				action: { kind: "record" },
				authority: "observation",
			},
			1_000,
		)
		const onError = vi.fn()
		bridge = createClaraAutomationEventBridge({ store, onError })
		bridge.start()
		const save = vi.spyOn(store.files, "put").mockImplementationOnce(() => {
			throw new Error("outbox unavailable")
		})
		emitActivity({ type: "chat.finished", runId: "failed" })
		await Promise.resolve()
		expect(onError).toHaveBeenCalledWith(expect.stringContaining("outbox unavailable"))

		save.mockRestore()
		emitActivity({ type: "chat.finished", runId: "recovered" })
		expect(pendingAutomationEvents(testAutomationStore(db), Date.now())).toHaveLength(1)
	})
	it("does not copy another user's private activity into this user's outbox", () => {
		store.createRule(
			{
				id: RULE_ID,
				name: "Private chat",
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				action: { kind: "record" },
				authority: "observation",
			},
			1000,
		)
		bridge = createClaraAutomationEventBridge({ store })
		bridge.start()
		emitActivity({ type: "chat.finished", userId: "someone-else", runId: "private" })
		emitActivity({ type: "chat.finished", userId: store.userId, runId: "own" })
		expect(pendingAutomationEvents(store, Date.now()).map((row) => row.event.payload.runId)).toEqual(["own"])
	})
})
