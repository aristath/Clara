import { describe, expect, it } from "vitest"
import {
	emitToLiveRunStream,
	finishLiveRunStream,
	getLiveRunStream,
	startLiveRunStream,
} from "./live-run-streams"

describe("live-run-streams", () => {
	it("appends non-token events and notifies listeners", () => {
		const entry = startLiveRunStream("r1")
		const seen: string[] = []
		entry.listeners.add((line) => seen.push(line))
		emitToLiveRunStream("r1", { type: "node:start", id: "a" })
		expect(entry.events.length).toBe(1)
		expect(seen.length).toBe(1)
	})

	it("does not store node:token events but still streams them to listeners", () => {
		const entry = startLiveRunStream("r2")
		const seen: string[] = []
		entry.listeners.add((line) => seen.push(line))
		emitToLiveRunStream("r2", { type: "node:token", id: "a", text: "hello" })
		expect(entry.events.length).toBe(0)
		expect(entry.tokenBuffers.get("a")).toBe("hello")
		expect(seen.length).toBe(1)
	})

	it("clears buffered token output when a step completes", () => {
		const entry = startLiveRunStream("r-token-clear")
		emitToLiveRunStream("r-token-clear", { type: "node:token", id: "a", text: "hello" })
		emitToLiveRunStream("r-token-clear", { type: "node:complete", id: "a", label: "A", output: "done" })
		expect(entry.tokenBuffers.has("a")).toBe(false)
	})

	it("caps events at 1000, FIFO-evicting older ones and counting drops", () => {
		const entry = startLiveRunStream("r3")
		for (let i = 0; i < 1100; i++) {
			emitToLiveRunStream("r3", { type: "node:start", id: `step-${i}` })
		}
		expect(entry.events.length).toBe(1000)
		expect(entry.dropped).toBe(100)
		expect(entry.events[0]).toContain("step-100")
		expect(entry.events[entry.events.length - 1]).toContain("step-1099")
	})

	it("finishLiveRunStream marks status and schedules deletion", () => {
		startLiveRunStream("r4")
		finishLiveRunStream("r4", "done")
		expect(getLiveRunStream("r4")?.status).toBe("done")
	})
})
