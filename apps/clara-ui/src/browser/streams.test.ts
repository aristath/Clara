import { afterEach, describe, expect, it, vi } from "vitest"
import {
	CHAT_STREAM_END_LINE,
	CHAT_STREAM_IDLE_TIMEOUT_MS,
	ChatStreamInterruptedError,
	parseChatStreamLine,
	readChatStream,
} from "./streams.js"
import { textContent, type MessageContent } from "./types.js"

afterEach(() => vi.useRealTimers())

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
	it("replaces failed content on retry, including reconnects, and keeps accepted actions", async () => {
		const image = { type: "image" as const, assetId: "accepted", filename: "image.png", mimeType: "image/png" }
		const retained = { version: 1, parts: [image] }
		const onContent = vi.fn<(content: MessageContent) => void>(),
			onRetry = vi.fn()
		const result = await readChatStream(
			streamLines([
				{ type: "retry", attempt: 2, content: retained, eventIndex: 3 },
				{ type: "text", text: "Recovered", eventIndex: 4 },
			]),
			{ initialContent: textContent("FAILED"), afterEventIndex: 2, onContent, onRetry },
		)
		expect(onRetry).toHaveBeenCalledWith(2)
		expect(onContent.mock.calls[0][0].parts).toMatchObject([image])
		expect(result).toMatchObject({
			type: "message",
			content: { parts: [image, { type: "text", text: "Recovered" }] },
		})
		expect(JSON.stringify(result)).not.toContain("FAILED")
		for (const bad of [-1, 0, 1.5, "2"])
			expect(parseChatStreamLine(JSON.stringify({ type: "retry", attempt: bad, content: retained }))).toBeNull()
	})
	it("keeps a quiet run alive on heartbeats without rendering them or advancing the cursor", async () => {
		vi.useFakeTimers()
		let source!: ReadableStreamDefaultController<Uint8Array>
		const cancel = vi.fn()
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				source = controller
			},
			cancel,
		})
		const onContent = vi.fn(),
			onEventIndex = vi.fn()
		const reading = readChatStream(body, { requireEndEvent: true, onContent, onEventIndex })
		for (let i = 0; i < 12; i++) {
			await vi.advanceTimersByTimeAsync(10_000)
			source.enqueue(new TextEncoder().encode("\n"))
			await vi.advanceTimersByTimeAsync(0)
		}
		expect(onContent).not.toHaveBeenCalled()
		expect(onEventIndex).not.toHaveBeenCalled()
		source.enqueue(new TextEncoder().encode(`${CHAT_STREAM_END_LINE}\n`))
		await expect(reading).resolves.toEqual({ type: "empty" })
		expect(cancel).toHaveBeenCalledOnce()
		expect(body.locked).toBe(false)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("treats premature EOF as an interruption only when the server advertises completion markers", async () => {
		const partial = [{ type: "text", text: "Partial", eventIndex: 0 }]
		await expect(readChatStream(streamLines(partial), { requireEndEvent: true })).rejects.toBeInstanceOf(
			ChatStreamInterruptedError,
		)
		await expect(readChatStream(streamLines(partial))).resolves.toMatchObject({ content: textContent("Partial") })
		await expect(
			readChatStream(streamLines([...partial, { type: "stream_end" }]), { requireEndEvent: true }),
		).resolves.toMatchObject({ content: textContent("Partial") })
		await expect(
			readChatStream(streamLines([{ type: "error", error: "Model failed" }]), { requireEndEvent: true }),
		).resolves.toMatchObject({ type: "error", error: "Model failed" })
	})

	it("cancels a blocked read immediately on navigation disposal and clears the deadline", async () => {
		vi.useFakeTimers()
		const controller = new AbortController(),
			cancel = vi.fn()
		const body = new ReadableStream<Uint8Array>({ cancel })
		const reading = readChatStream(body, { signal: controller.signal, requireEndEvent: true })
		const assertion = expect(reading).rejects.toMatchObject({ name: "AbortError" })
		controller.abort()
		await assertion
		expect(cancel).toHaveBeenCalledOnce()
		expect(body.locked).toBe(false)
		expect(vi.getTimerCount()).toBe(0)
	})

	it("uses the production liveness deadline and cancels only the stalled subscription", async () => {
		vi.useFakeTimers()
		const cancel = vi.fn(),
			body = new ReadableStream<Uint8Array>({ cancel })
		const reading = readChatStream(body, { requireEndEvent: true })
		const assertion = expect(reading).rejects.toBeInstanceOf(ChatStreamInterruptedError)
		await vi.advanceTimersByTimeAsync(CHAT_STREAM_IDLE_TIMEOUT_MS)
		await assertion
		expect(cancel).toHaveBeenCalledOnce()
		expect(body.locked).toBe(false)
	})
	it("detects an open connection that stops delivering data without waiting for EOF", async () => {
		vi.useFakeTimers()
		let source!: ReadableStreamDefaultController<Uint8Array>
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				source = controller
			},
		})
		let failure: unknown
		const reading = readChatStream(body, { idleTimeoutMs: 25 }).catch((error: unknown) => {
			failure = error
		})
		try {
			await vi.advanceTimersByTimeAsync(30)
			expect(failure).toBeInstanceOf(Error)
		} finally {
			try {
				source.close()
			} catch {
				/* Recovery already canceled the reader. */
			}
			await reading
		}
	})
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
	it("keeps message-owned voice and delivery instructions without a seed or model snapshot", () => {
		const speech = { mode: "custom" as const, language: "English", voice: "Vivian", instructions: "Warmly." }
		const part = {
			type: "audio" as const,
			assetId: "speech",
			filename: "Speech",
			mimeType: "audio/vnd.clara.speech+json",
			transcript: "Hi",
			speech,
		}
		expect(parseChatStreamLine(JSON.stringify(part))).toMatchObject({ type: "audio", speech, transcript: "Hi" })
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

	it("ignores retired context events and continues receiving text", async () => {
		const result = await readChatStream(
			streamLines([
				{ type: "context_snapshot_committed", snapshotId: 7, summaryMessageIds: [81] },
				{ type: "compaction_committed", assistantMessageId: 88 },
				{ type: "compact", payload: "old summary" },
				{ type: "text", text: "Current answer" },
			]),
		)
		expect(result).toEqual({ type: "message", content: textContent("Current answer") })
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

	it("ignores retired client-owned compaction events", () => {
		expect(parseChatStreamLine(JSON.stringify({ type: "compact", payload: "legacy" }))).toBeNull()
	})
})
