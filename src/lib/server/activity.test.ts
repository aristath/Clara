import { describe, expect, it, beforeEach, vi } from "vitest"
import { encodeActivitySse, emitActivity, recentActivity, resetActivityForTests, subscribeActivity } from "./activity"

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

	it("notifies subscribers and supports unsubscribe", () => {
		const listener = vi.fn()
		const unsubscribe = subscribeActivity(listener)
		emitActivity({ type: "one" })
		unsubscribe()
		emitActivity({ type: "two" })

		expect(listener).toHaveBeenCalledTimes(1)
		expect(listener.mock.calls[0][0].type).toBe("one")
	})

	it("encodes SSE with id, named event, and JSON data", () => {
		const envelope = emitActivity({ type: "chat.finished", runId: "r1", status: "done" })
		const encoded = encodeActivitySse(envelope)

		expect(encoded).toContain("id: 1\n")
		expect(encoded).toContain("event: chat.finished\n")
		expect(encoded).toContain('"type":"chat.finished"')
		expect(encoded.endsWith("\n\n")).toBe(true)
	})
})
