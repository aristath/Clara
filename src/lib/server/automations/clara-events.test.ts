import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { emitActivity } from "$lib/server/observability/activity"
import type { ActivityListener } from "$lib/server/observability/activity"
import { createClaraAutomationEventBridge, type ClaraAutomationEventBridge } from "./clara-events"
import { pendingAutomationEvents } from "./event-outbox"
import { type AutomationStore } from "./store"

const RULE_ID = "11111111-1111-4111-8111-111111111111"

describe("Clara automation activity bridge", () => {
	let store: AutomationStore
	let bridge: ClaraAutomationEventBridge

	beforeEach(() => {
		store = createAutomationStore()
	})

	afterEach(async () => {
		await bridge?.stop()

		vi.useRealTimers()
	})

	it("persists only activity types consumed by an enabled Clara rule", async () => {
		bridge = createClaraAutomationEventBridge({ store })
		bridge.start()
		await emitActivity({ type: "chat.finished", runId: "ignored-before-rule" })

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
		await emitActivity({ type: "system.heartbeat", status: "ok" })
		const matched = await emitActivity({ type: "chat.finished", runId: "run-1", status: "done" })

		const events = pendingAutomationEvents(store, Date.now()).map((entry) => entry.event)
		expect(events).toEqual([
			{
				id: `clara:${matched.publicationId}`,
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

		await bridge.stop()
		await emitActivity({ type: "chat.finished", runId: "after-stop" })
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
		await emitActivity({ type: "chat.finished", runId: "failed" })
		await Promise.resolve()
		expect(onError).toHaveBeenCalledWith(expect.stringContaining("outbox unavailable"))

		save.mockRestore()
		await emitActivity({ type: "chat.finished", runId: "recovered" })
		expect(pendingAutomationEvents(store, Date.now())).toHaveLength(1)
	})

	it("keeps the original accepted activity when Core replays its identity with new stream metadata", async () => {
		await store.createRule(
			{
				id: RULE_ID,
				name: "Playbook completion",
				trigger: { kind: "clara", eventTypes: ["playbook.finished"] },
				action: { kind: "record" },
				authority: "observation",
			},
			1000,
		)
		let receive!: ActivityListener
		const onError = vi.fn()
		bridge = createClaraAutomationEventBridge({
			store,
			onError,
			subscribe: (listener) => {
				receive = listener
				return () => undefined
			},
		})
		bridge.start()
		receive({
			publicationId: "original-playbook-completion",
			seq: 41,
			ts: new Date(1000).toISOString(),
			type: "playbook.finished",
			event: { type: "playbook.finished", runId: "original", ts: new Date(1000).toISOString() },
		})
		await bridge.stop()
		const accepted = pendingAutomationEvents(store, Date.now())
		expect(accepted).toHaveLength(1)
		bridge.start()
		receive({
			publicationId: "original-playbook-completion",
			seq: 1,
			ts: new Date(2000).toISOString(),
			type: "playbook.finished",
			event: { type: "playbook.finished", runId: "original", ts: new Date(2000).toISOString() },
		})
		await bridge.stop()
		expect(onError).not.toHaveBeenCalled()
		expect(pendingAutomationEvents(store, Date.now())).toEqual(accepted)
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
		await emitActivity({ type: "chat.finished", userId: "someone-else", runId: "private" })
		await emitActivity({ type: "chat.finished", userId: store.userId, runId: "own" })
		expect(pendingAutomationEvents(store, Date.now()).map((row) => row.event.payload.runId)).toEqual(["own"])
	})
})
