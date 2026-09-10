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

	it("treats a committed context snapshot as non-terminal and keeps later streamed text", async () => {
		const snapshots: unknown[] = []
		const result = await readChatStream(
			streamLines([
				{ type: "context_snapshot_committed", snapshotId: 7, summaryMessageIds: [81, 82] },
				{ type: "text", text: "answer after compaction" },
			]),
			{ onContextSnapshot: (snapshot) => snapshots.push(snapshot) },
		)

		expect(result).toEqual({ type: "message", text: "answer after compaction" })
		expect(snapshots).toEqual([{ type: "context_snapshot_committed", snapshotId: 7, summaryMessageIds: [81, 82] }])
	})

	it("rejects malformed context snapshot events", () => {
		expect(
			parseChatStreamLine(
				JSON.stringify({ type: "context_snapshot_committed", snapshotId: 0, summaryMessageIds: [88] }),
			),
		).toBeNull()
		expect(
			parseChatStreamLine(
				JSON.stringify({ type: "context_snapshot_committed", snapshotId: 7, summaryMessageIds: [0] }),
			),
		).toBeNull()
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
