import { describe, expect, it } from "vitest"
import {
	applyTaskRunEvent,
	initialTaskRunViewState,
	parseTaskRunStreamLine,
} from "./task-run-view"

describe("parseTaskRunStreamLine", () => {
	it("parses SSE data lines", () => {
		expect(parseTaskRunStreamLine('data: {"type":"done"}\r')).toEqual({ type: "done" })
		expect(parseTaskRunStreamLine('data: {"type":"cancelled"}\r')).toEqual({ type: "cancelled" })
	})

	it("ignores non-data and malformed lines", () => {
		expect(parseTaskRunStreamLine("event: ping")).toBeNull()
		expect(parseTaskRunStreamLine("data: nope")).toBeNull()
	})
})

describe("applyTaskRunEvent", () => {
	it("builds structural task run logs", () => {
		let state = initialTaskRunViewState("running")
		state = applyTaskRunEvent(state, { type: "node:start", id: "fetch", label: "Fetch" }).state
		state = applyTaskRunEvent(state, { type: "node:waiting", id: "fetch", label: "Fetch", reason: "agent_idle" }).state
		state = applyTaskRunEvent(state, { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }).state
		state = applyTaskRunEvent(state, { type: "done" }).state

		expect(state).toMatchObject({
			status: "done",
			error: "",
			log: ["> Fetch", "... Fetch: waiting for agent idle", "✓ Fetch", "-- done --"],
		})
	})

	it("keeps live token output separate from structural logs", () => {
		let state = initialTaskRunViewState("running")
		state = applyTaskRunEvent(state, { type: "node:token", id: "prompt", text: "hel" }).state
		state = applyTaskRunEvent(state, { type: "node:token", id: "prompt", text: "lo" }).state

		expect(state.liveOutput).toBe("hello")
		expect(state.log).toEqual([])
	})

	it("clears live token output when a step attempt is reset", () => {
		let state = initialTaskRunViewState("running")
		state = applyTaskRunEvent(state, { type: "node:token", id: "prompt", text: "bad loop" }).state
		state = applyTaskRunEvent(state, { type: "node:reset", id: "prompt" }).state

		expect(state.liveOutput).toBe("")
		expect(state.log).toEqual([])
	})

	it("marks done runs with node errors as failed", () => {
		let state = initialTaskRunViewState("running")
		state = applyTaskRunEvent(state, { type: "node:error", id: "read", label: "Read", error: "boom" }).state
		state = applyTaskRunEvent(state, { type: "done" }).state

		expect(state.status).toBe("error")
		expect(state.error).toBe("boom")
		expect(state.log).toEqual(["✗ Read", "-- done --"])
	})

	it("marks cancelled runs distinctly from completed runs", () => {
		let state = initialTaskRunViewState("running")
		state = applyTaskRunEvent(state, { type: "cancelled" }).state

		expect(state.status).toBe("cancelled")
		expect(state.error).toBe("")
		expect(state.log).toEqual(["-- cancelled --"])
	})

	it("returns MAGI output as an effect instead of mutating external stores", () => {
		const result = applyTaskRunEvent(
			initialTaskRunViewState("running"),
			{ type: "magi:output", id: "review", label: "Review", output: "ok" },
			"2026-05-07 10:00:00",
		)

		expect(result.effect?.magiOutput).toEqual({
			stepId: "review",
			label: "Review",
			output: "ok",
			timestamp: "2026-05-07 10:00:00",
		})
	})
})
