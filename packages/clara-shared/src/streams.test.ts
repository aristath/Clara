import { describe, expect, it } from "vitest"
import { parseChatStreamLine, readChatStream } from "./streams.ts"

function streamLines(events: unknown[]): ReadableStream<Uint8Array> {
	const body = events.map((event) => `${JSON.stringify(event)}\n`).join("")
	return new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(body))
			controller.close()
		},
	})
}

describe("structured chat streams", () => {
	it("parses canonical tool events without losing their payload", () => {
		expect(
			parseChatStreamLine(
				JSON.stringify({ type: "tool_result", id: "call-1", name: "search", result: "found", isError: true }),
			),
		).toEqual({ type: "tool_result", id: "call-1", name: "search", result: "found", isError: true })
	})

	it("projects structured tools into the legacy visible transcript in event order", async () => {
		const snapshots: string[] = []
		const result = await readChatStream(
			streamLines([
				{ type: "text", text: "<think>plan</think>Before" },
				{ type: "tool_call", id: "call-1", name: "search", args: { q: "one" } },
				{ type: "tool_result", id: "call-1", name: "search", result: "answer" },
				{ type: "text", text: "<think>verify</think>After" },
			]),
			{ onVisibleText: (text) => snapshots.push(text) },
		)

		expect(result.type).toBe("message")
		if (result.type !== "message") throw new Error("expected message")
		expect(result.text).toMatch(
			/<think>plan<\/think>Before.*Tool call: `search`.*Tool result: `search`.*<think>verify<\/think>After/s,
		)
		expect(snapshots.at(-1)).toBe(result.text)
	})

	it("recognizes server-owned compaction without losing later streamed text", async () => {
		const result = await readChatStream(
			streamLines([
				{ type: "compaction_committed", assistantMessageId: 88 },
				{ type: "text", text: "answer after compaction" },
			]),
		)

		expect(result).toEqual({
			type: "compact",
			visibleText: "answer after compaction",
			payload: "",
		})
	})

	it("preserves the assistant row assigned at the compaction boundary", () => {
		expect(
			parseChatStreamLine(
				JSON.stringify({ type: "compaction_committed", payload: "replacement", assistantMessageId: 88 }),
			),
		).toEqual({ type: "compaction_committed", payload: "replacement", assistantMessageId: 88 })
	})

	it("preserves stream event indexes for reconnect cursors", () => {
		expect(parseChatStreamLine(JSON.stringify({ type: "text", text: "next", eventIndex: 17 }))).toEqual({
			type: "text",
			text: "next",
			eventIndex: 17,
		})
	})

	it("continues to understand client-owned compaction from older Core versions", () => {
		expect(parseChatStreamLine(JSON.stringify({ type: "compact", payload: "legacy" }))).toEqual({
			type: "compact",
			payload: "legacy",
		})
	})
})
