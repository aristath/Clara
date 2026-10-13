import { afterEach, describe, expect, it, vi } from "vitest"
import { readPlaybookRunStream, reconnectPlaybookRun, startPlaybookRun } from "./playbook-client"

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

describe("playbook run API helpers", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("returns null when reconnect finds no active run", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
		)

		await expect(reconnectPlaybookRun("daily playbook")).resolves.toBeNull()
		expect(fetch).toHaveBeenCalledWith("/api/playbooks/daily%20playbook/run", { signal: undefined })
	})

	it("rejects run starts without a response body", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(new Response(null, { status: 200 }))),
		)

		await expect(startPlaybookRun("daily", "balanced")).rejects.toThrow("Empty response")
	})
})
