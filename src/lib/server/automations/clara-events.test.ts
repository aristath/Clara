import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { emitActivity, resetActivityForTests } from "$lib/server/observability/activity"
import { createClaraAutomationEventBridge, type ClaraAutomationEventBridge } from "./clara-events"
import { pendingAutomationEvents } from "./event-outbox"
import { type AutomationStore } from "./store"

const RULE_ID = "11111111-1111-4111-8111-111111111111"

describe("Clara automation activity bridge", () => {
	let store: AutomationStore
	let bridge: ClaraAutomationEventBridge

	beforeEach(() => {
		vi.useFakeTimers()
		vi.setSystemTime(Date.UTC(2026, 7, 28, 9))
		resetActivityForTests()

		store = createAutomationStore()
	})

	afterEach(async () => {
		await bridge?.stop()

		resetActivityForTests()
		vi.useRealTimers()
	})

	it("persists only activity types consumed by an enabled Clara rule", async () => {
		bridge = createClaraAutomationEventBridge({ store })
		bridge.start()
		emitActivity({ type: "chat.finished", runId: "ignored-before-rule" })

		await store.createRule(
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

		const events = pendingAutomationEvents(store, Date.now()).map((entry) => entry.event)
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
		expect(pendingAutomationEvents(store, Date.now())).toHaveLength(1)
	})

	it("reports an outbox failure without losing its activity subscription", async () => {
		await store.createRule(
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
		const query = store.files.query.bind(store.files)
		const save = vi.spyOn(store.files, "query").mockImplementation((op, args) => {
			if (op === "eventEnqueue") throw new Error("outbox unavailable")
			return query(op, args)
		})
		emitActivity({ type: "chat.finished", runId: "failed" })
		await Promise.resolve()
		expect(onError).toHaveBeenCalledWith(expect.stringContaining("outbox unavailable"))

		save.mockRestore()
		emitActivity({ type: "chat.finished", runId: "recovered" })
		expect(pendingAutomationEvents(store, Date.now())).toHaveLength(1)
	})
	it("does not copy another user's private activity into this user's outbox", async () => {
		await store.createRule(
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
