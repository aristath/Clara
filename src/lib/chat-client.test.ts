import { afterEach, describe, expect, it, vi } from "vitest"
import {
	loadMessagesAndReactions,
	readChatStream,
	reconnectChatRun,
	startChatRun,
	toggleMessageReaction,
	uploadImageFiles,
} from "./chat-client"
import { sessionStore } from "./store/session"

function streamFrom(chunks: string[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			const encoder = new TextEncoder()
			for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
			controller.close()
		},
	})
}

describe("readChatStream", () => {
	it("streams visible text while returning the final message", async () => {
		const visible: string[] = []

		const result = await readChatStream(streamFrom(["hel", "lo"]), {
			onVisibleText: (text) => visible.push(text),
		})

		expect(visible).toEqual(["hel", "hello"])
		expect(result).toEqual({ type: "message", text: "hello" })
	})

	it("detects compaction sentinels split across chunks", async () => {
		const visible: string[] = []

		const result = await readChatStream(streamFrom(["visible\n__COM", "PACT__:eyJvayI6dHJ1ZX0="]), {
			onVisibleText: (text) => visible.push(text),
		})

		expect(visible.at(-1)).toBe("visible")
		expect(result).toEqual({
			type: "compact",
			visibleText: "visible",
			payload: "eyJvayI6dHJ1ZX0=",
		})
	})

	it("separates streamed content from terminal errors", async () => {
		const result = await readChatStream(streamFrom(["partial\n__ERROR__:tool failed"]))

		expect(result).toEqual({
			type: "error",
			visibleText: "partial",
			error: "tool failed",
		})
	})

	it("strips context-usage sentinels and reports token usage", async () => {
		const usage = Buffer.from(JSON.stringify({
			model: "qwen",
			requestIndex: 1,
			promptTokens: 17,
			completionTokens: 2,
			totalTokens: 19,
		})).toString("base64")
		const visible: string[] = []
		const usages: unknown[] = []

		const result = await readChatStream(streamFrom(["hel", `\n__CONTEXT__:${usage}\n`, "lo"]), {
			onVisibleText: (text) => visible.push(text),
			onContextUsage: (value) => usages.push(value),
		})

		expect(visible.at(-1)).toBe("hello")
		expect(usages).toEqual([{
			model: "qwen",
			requestIndex: 1,
			promptTokens: 17,
			completionTokens: 2,
			totalTokens: 19,
		}])
		expect(result).toEqual({ type: "message", text: "hello" })
	})

	it("does not expose split context-usage sentinels as visible text", async () => {
		const usage = Buffer.from(JSON.stringify({ totalTokens: 19 })).toString("base64")
		const visible: string[] = []

		await readChatStream(streamFrom(["hello\n__CON", `TEXT__:${usage}\n`]), {
			onVisibleText: (text) => visible.push(text),
		})

		expect(visible).toEqual(["hello", "hello"])
	})

	it("returns empty when the stream has no content", async () => {
		await expect(readChatStream(streamFrom([]))).resolves.toEqual({ type: "empty" })
	})
})

describe("chat API helpers", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("extracts run headers from successful chat starts", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				new Response("ok", {
					headers: {
						"X-Chat-Run-Id": "run-1",
						"X-Assistant-Message-Id": "42",
					},
				}),
			),
		)

		const run = await startChatRun({
			messages: [],
			sessionId: "s1",
			temperature: 0.7,
			mode: "balanced",
		}, new AbortController().signal)

		expect(run.runId).toBe("run-1")
		expect(run.assistantMessageId).toBe(42)
		expect(run.body).toBeTruthy()
	})

	it("encodes session ids when loading reactions", async () => {
		vi.spyOn(sessionStore, "loadMessages").mockResolvedValueOnce([])
		const fetchMock = vi.fn(async () => Response.json({}))
		vi.stubGlobal("fetch", fetchMock)

		await loadMessagesAndReactions("folder/session")

		expect(fetchMock).toHaveBeenCalledWith("/api/sessions/folder%2Fsession/reactions")
	})

	it("returns null for reconnects without active streams", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })))

		await expect(reconnectChatRun("s1", new AbortController().signal)).resolves.toBeNull()
	})

	it("uploads image files as chat image parts", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					id: "asset-1",
					mimeType: "image/png",
					filename: "image.png",
					url: "/api/assets/asset-1",
					width: 10,
					height: 20,
					sizeBytes: 30,
				}),
			),
		)
		const files = [new File(["x"], "image.png", { type: "image/png" })] as unknown as FileList

		await expect(uploadImageFiles(files)).resolves.toEqual([
			{
				type: "image",
				assetId: "asset-1",
				mimeType: "image/png",
				filename: "image.png",
				url: "/api/assets/asset-1",
				width: 10,
				height: 20,
				sizeBytes: 30,
				source: "upload",
			},
		])
	})

	it("returns the next reaction state after server writes", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })))

		await expect(toggleMessageReaction(1, "thumbs_up", "thumbs_up")).resolves.toBeNull()
		await expect(toggleMessageReaction(1, undefined, "thumbs_down")).resolves.toBe("thumbs_down")
	})
})
