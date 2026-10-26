import { describe, expect, it, beforeEach, vi } from "vitest"
import {
	activityVisibleToUser,
	configureActivityHeartbeat,
	encodeActivitySse,
	emitActivity,
	emitTransientActivity,
	heartbeatEvent,
	recentActivity,
	resetActivityForTests,
	startActivityHeartbeat,
	subscribeActivity,
} from "./activity"

beforeEach(() => resetActivityForTests())

describe("activity bus", () => {
	it("emits sequenced envelopes with full event payloads", () => {
		const first = emitActivity({ type: "chat.started", runId: "r1" })
		const second = emitActivity({ type: "llm.token", runId: "r1", channel: "content", text: "hello" })

		expect(first.seq).toBe(1)
		expect(second.seq).toBe(2)
		expect(second.type).toBe("llm.token")
		expect(second.event).toMatchObject({
			type: "llm.token",
			runId: "r1",
			channel: "content",
			text: "hello",
		})
		expect(typeof second.event.ts).toBe("string")
	})

	it("replays events after a sequence number", () => {
		emitActivity({ type: "a" })
		emitActivity({ type: "b" })
		emitActivity({ type: "c" })

		expect(recentActivity(1).map((event) => event.type)).toEqual(["b", "c"])
	})

	it("keeps user-scoped activity private while retaining shared system events", () => {
		const user1 = emitActivity({ type: "llm.token", userId: "user-1", text: "private" })
		const user2 = emitActivity({ type: "llm.token", userId: "user-2", text: "other" })
		const system = emitActivity({ type: "system.heartbeat" })

		expect(activityVisibleToUser(user1, "user-1")).toBe(true)
		expect(activityVisibleToUser(user2, "user-1")).toBe(false)
		expect(activityVisibleToUser(system, "user-1")).toBe(true)
	})

	it("notifies subscribers and supports unsubscribe", () => {
		const listener = vi.fn()
		const unsubscribe = subscribeActivity(listener)
		emitActivity({ type: "one" })
		unsubscribe()
		emitActivity({ type: "two" })

		expect(listener).toHaveBeenCalledTimes(1)
		expect((listener.mock.calls[0][0] as { type: string }).type).toBe("one")
	})

	it("encodes SSE with id, named event, and JSON data", () => {
		const envelope = emitActivity({ type: "chat.finished", runId: "r1", status: "done" })
		const encoded = encodeActivitySse(envelope)

		expect(encoded).toContain("id: 1\n")
		expect(encoded).toContain("event: chat.finished\n")
		expect(encoded).toContain('"type":"chat.finished"')
		expect(encoded.endsWith("\n\n")).toBe(true)
	})

	it("builds lightweight system heartbeat payloads", () => {
		expect(heartbeatEvent(1234)).toMatchObject({
			type: "system.heartbeat",
			scope: "system",
			status: "ok",
			now: 1234,
			heartbeatMs: 1500,
		})
		const numberMatcher = expect.any(Number) as unknown
		expect(heartbeatEvent().memory).toMatchObject({
			rss: numberMatcher,
			heapUsed: numberMatcher,
		})
	})

	it("starts heartbeat once and emits startup activity", () => {
		startActivityHeartbeat()
		startActivityHeartbeat()
		expect(recentActivity().map((event) => event.type)).toEqual(["system.started", "system.heartbeat"])
	})

	it("can configure heartbeat interval before startup", () => {
		startActivityHeartbeat(1750)

		expect(recentActivity()[0].event.heartbeatMs).toBe(1750)
		expect(heartbeatEvent().heartbeatMs).toBe(1750)
	})

	it("emits a heartbeat when a running interval is reconfigured", () => {
		startActivityHeartbeat()
		configureActivityHeartbeat(2200)

		const events = recentActivity()
		expect(events.map((event) => event.type)).toEqual(["system.started", "system.heartbeat", "system.heartbeat"])
		expect(events[2].event.heartbeatMs).toBe(2200)
	})
})

it("hands completion notices to connected listeners without retaining history", () => {
	const listener = vi.fn()
	const stop = subscribeActivity(listener)
	const event = emitTransientActivity({ type: "media.creation.completed", userId: "user-1", assetIds: ["asset"] })
	expect(listener).toHaveBeenCalledWith(event)
	expect(recentActivity()).toEqual([])
	stop()
})
