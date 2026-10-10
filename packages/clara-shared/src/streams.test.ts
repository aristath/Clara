import { describe, expect, it } from "vitest"
import { parseChatStreamLine, readChatStream } from "./streams.ts"
import { textContent, type MessageContent } from "./types.ts"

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
	const image = { type: "image" as const, assetId: "asset-1", filename: "generated.png", mimeType: "image/png" }

	it("shows a recovery notice without ending the stream or adding it to the assistant message", async () => {
		const notices: string[] = []
		const result = await readChatStream(
			streamLines([
				{ type: "notice", text: "Continuing with recent context", eventIndex: 0 },
				{ type: "text", text: "The answer", eventIndex: 1 },
			]),
			{ onNotice: (text) => notices.push(text) },
		)
		expect(notices).toEqual(["Continuing with recent context"])
		expect(result).toEqual({ type: "message", content: textContent("The answer") })
		expect(parseChatStreamLine(JSON.stringify({ type: "notice", text: 42 }))).toBeNull()
	})

	it("retains image attachments through prose, replay, and an empty reconnect", async () => {
		const snapshots: MessageContent[] = []
		await readChatStream(
			streamLines([
				{ ...image, eventIndex: 0 },
				{ type: "text", text: "Done.", eventIndex: 1 },
			]),
			{
				onContent: (content) => snapshots.push(content),
			},
		)
		expect(snapshots[0].parts).toMatchObject([image])
		expect(snapshots[1].parts).toMatchObject([image, { type: "text", text: "Done." }])
		const replayed: MessageContent[] = []
		await readChatStream(
			streamLines([
				{ ...image, eventIndex: 0 },
				{ type: "text", text: " More.", eventIndex: 2 },
			]),
			{
				initialContent: snapshots[1],
				afterEventIndex: 1,
				onContent: (content) => replayed.push(content),
			},
		)
		expect(replayed).toHaveLength(1)
		expect(replayed[0].parts).toMatchObject([image, { type: "text", text: "Done. More." }])
		await expect(
			readChatStream(streamLines([]), { initialContent: { version: 1, parts: [image] }, afterEventIndex: 0 }),
		).resolves.toEqual({ type: "message", content: { version: 1, parts: [image] } })
	})

	it("keeps pre-steer images in their original assistant row", async () => {
		let content: MessageContent = textContent("")
		let previous: MessageContent | undefined
		await readChatStream(
			streamLines([
				image,
				{ type: "steer", deliveredIds: [5], assistantMessageId: 6 },
				{ type: "text", text: "New reply." },
			]),
			{
				onContent: (next) => {
					content = next
				},
				onSteer: () => {
					previous = content
				},
			},
		)
		expect(previous?.parts).toMatchObject([image])
		expect(content.parts).toEqual([{ type: "text", text: "New reply." }])
	})

	it("rejects image events without a real asset reference or image MIME type", () => {
		expect(parseChatStreamLine(JSON.stringify({ ...image, assetId: "" }))).toBeNull()
		expect(parseChatStreamLine(JSON.stringify({ ...image, mimeType: "text/html" }))).toBeNull()
	})

	it("keeps a completed image when later response generation fails", async () => {
		let content: MessageContent = textContent("")
		const result = await readChatStream(streamLines([image, { type: "error", error: "Model unavailable" }]), {
			onContent: (next) => {
				content = next
			},
		})
		expect(result.type).toBe("error")
		expect(content.parts).toMatchObject([image])
	})
	it("retains a playable video through streaming, persistence and reconnect", async () => {
		const video = { type: "video" as const, assetId: "video-1", filename: "video.mp4", mimeType: "video/mp4" }
		expect(parseChatStreamLine(JSON.stringify(video))).toMatchObject(video)
		expect(parseChatStreamLine(JSON.stringify({ ...video, mimeType: "text/html" }))).toBeNull()
		const result = await readChatStream(streamLines([{ ...video, eventIndex: 0 }]))
		expect(result).toMatchObject({ type: "message", content: { parts: [video] } })
	})
	it("retains playable audio, transcript and reconnect cursor through structured streaming", async () => {
		const audio = {
			type: "audio" as const,
			assetId: "speech-1",
			filename: "speech.wav",
			mimeType: "audio/wav",
			transcript: "Hello",
			url: "https://untrusted.invalid/",
			eventIndex: 9,
		}
		const event = parseChatStreamLine(JSON.stringify(audio))
		expect(event).toMatchObject({ ...audio, url: "/api/assets/speech-1" })
		let parts: unknown
		await readChatStream(streamLines([audio]), {
			onContent: (content) => {
				parts = content.parts
			},
		})
		expect(parts).toMatchObject([{ type: "audio", assetId: "speech-1", transcript: "Hello" }])
		expect(parseChatStreamLine(JSON.stringify({ ...audio, mimeType: "text/html" }))).toBeNull()
	})
	it("parses canonical tool events without losing their payload", () => {
		expect(
			parseChatStreamLine(
				JSON.stringify({ type: "tool_result", id: "call-1", name: "search", result: "found", isError: true }),
			),
		).toEqual({ type: "tool_result", id: "call-1", name: "search", result: "found", isError: true })
	})

	it("retains structured tools once in canonical event order", async () => {
		const snapshots: MessageContent[] = []
		const result = await readChatStream(
			streamLines([
				{ type: "text", text: "<think>plan</think>Before" },
				{ type: "tool_call", id: "call-1", name: "search", args: { q: "one" } },
				{ type: "tool_result", id: "call-1", name: "search", result: "answer" },
				{ type: "text", text: "<think>verify</think>After" },
			]),
			{ onContent: (content) => snapshots.push(content) },
		)

		expect(result.type).toBe("message")
		if (result.type !== "message") throw new Error("expected message")
		expect(result.content.parts.map((part) => part.type)).toEqual(["text", "tool_call", "tool_result", "text"])
		expect(JSON.stringify(result)).not.toContain("clara-tool-trace")
		expect(snapshots.at(-1)).toBe(result.content)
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

		expect(result).toEqual({ type: "message", content: textContent("answer after compaction") })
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
