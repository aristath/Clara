import { describe, expect, it } from "vitest"
import {
	applyPlaybookRunEvent,
	initialPlaybookRunViewState,
	parsePlaybookRunStreamLine,
	readPlaybookRunStream,
} from "./playbook-run-view"

describe("parsePlaybookRunStreamLine", () => {
	it("parses SSE data lines", () => {
		expect(parsePlaybookRunStreamLine('data: {"type":"done"}\r')).toEqual({ type: "done" })
		expect(parsePlaybookRunStreamLine('data: {"type":"cancelled"}\r')).toEqual({ type: "cancelled" })
	})

	it("ignores non-data and malformed lines", () => {
		expect(parsePlaybookRunStreamLine("event: ping")).toBeNull()
		expect(parsePlaybookRunStreamLine("data: nope")).toBeNull()
	})
})

describe("applyPlaybookRunEvent", () => {
	it("builds structural playbook run logs", () => {
		let state = initialPlaybookRunViewState("running")
		state = applyPlaybookRunEvent(state, { type: "node:start", id: "fetch", label: "Fetch" }).state
		state = applyPlaybookRunEvent(state, {
			type: "node:waiting",
			id: "fetch",
			label: "Fetch",
			reason: "agent_idle",
		}).state
		state = applyPlaybookRunEvent(state, { type: "node:complete", id: "fetch", label: "Fetch", output: "ok" }).state
		state = applyPlaybookRunEvent(state, { type: "done" }).state

		expect(state).toMatchObject({
			status: "done",
			error: "",
			log: ["> Fetch", "... Fetch: waiting for agent idle", "✓ Fetch", "-- done --"],
		})
	})

	it("keeps live token output separate from structural logs", () => {
		let state = initialPlaybookRunViewState("running")
		state = applyPlaybookRunEvent(state, { type: "node:token", id: "prompt", text: "hel" }).state
		state = applyPlaybookRunEvent(state, { type: "node:token", id: "prompt", text: "lo" }).state

		expect(state.liveOutput).toBe("hello")
		expect(state.log).toEqual([])
	})

	it("marks done runs with node errors as failed", () => {
		let state = initialPlaybookRunViewState("running")
		state = applyPlaybookRunEvent(state, { type: "node:error", id: "read", label: "Read", error: "boom" }).state
		state = applyPlaybookRunEvent(state, { type: "done" }).state

		expect(state.status).toBe("error")
		expect(state.error).toBe("boom")
		expect(state.log).toEqual(["✗ Read", "-- done --"])
	})

	it("marks cancelled runs distinctly from completed runs", () => {
		let state = initialPlaybookRunViewState("running")
		state = applyPlaybookRunEvent(state, { type: "cancelled" }).state

		expect(state.status).toBe("cancelled")
		expect(state.error).toBe("")
		expect(state.log).toEqual(["-- cancelled --"])
	})

	it("returns MAGI output as an effect instead of mutating external stores", () => {
		const result = applyPlaybookRunEvent(
			initialPlaybookRunViewState("running"),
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

function streamFrom(chunks: string[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder()
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
			controller.close()
		},
	})
}

describe("readPlaybookRunStream", () => {
	it("parses events split across chunks", async () => {
		const events: unknown[] = []

		await readPlaybookRunStream(
			streamFrom(['data: {"type":"node:token","id":"a","text":"hel"', '}\ndata: {"type":"done"}\n']),
			(event) => events.push(event),
		)

		expect(events).toEqual([{ type: "node:token", id: "a", text: "hel" }, { type: "done" }])
	})

	it("parses a final event without a trailing newline", async () => {
		const events: unknown[] = []

		await readPlaybookRunStream(streamFrom(['data: {"type":"cancelled"}']), (event) => events.push(event))

		expect(events).toEqual([{ type: "cancelled" }])
	})

	it("ignores malformed stream lines", async () => {
		const events: unknown[] = []

		await readPlaybookRunStream(streamFrom(['event: ping\ndata: nope\ndata: {"type":"done"}\n']), (event) =>
			events.push(event),
		)

		expect(events).toEqual([{ type: "done" }])
	})
})
