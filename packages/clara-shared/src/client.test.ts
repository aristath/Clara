import { afterEach, describe, expect, it, vi } from "vitest"
import { createClaraClient } from "./client"
import { CHAT_STREAM_IDLE_TIMEOUT_MS, ChatStreamInterruptedError } from "./streams"

afterEach(() => vi.useRealTimers())

describe("chat connection deadlines", () => {
	it("releases a reconnect waiting indefinitely for response headers as a recoverable transport error", async () => {
		vi.useFakeTimers()
		const fetcher = vi.fn(
			(_url: unknown, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
						once: true,
					})
				}),
		) as unknown as typeof fetch
		const client = createClaraClient({ fetcher })
		const reading = client.chat.reconnect("chat", undefined, { runId: "existing", afterEventIndex: 7 })
		const assertion = expect(reading).rejects.toBeInstanceOf(ChatStreamInterruptedError)
		await vi.advanceTimersByTimeAsync(CHAT_STREAM_IDLE_TIMEOUT_MS)
		await assertion
		expect(vi.getTimerCount()).toBe(0)
		expect(vi.mocked(fetcher).mock.calls[0][0]).toContain("runId=existing&afterEventIndex=7")
	})

	it("clears the headers deadline while retaining caller cancellation for a healthy long stream", async () => {
		vi.useFakeTimers()
		const body = new ReadableStream<Uint8Array>()
		const fetcher = vi
			.fn()
			.mockResolvedValue(
				new Response(body, { headers: { "X-Clara-Chat-Liveness": "1" } }),
			) as unknown as typeof fetch
		const client = createClaraClient({ fetcher }),
			controller = new AbortController()
		const stream = await client.chat.reconnect("chat", controller.signal)
		expect(stream?.requiresEndEvent).toBe(true)
		const signal = vi.mocked(fetcher).mock.calls[0][1]?.signal
		await vi.advanceTimersByTimeAsync(CHAT_STREAM_IDLE_TIMEOUT_MS * 3)
		expect(signal?.aborted).toBe(false)
		controller.abort()
		expect(signal?.aborted).toBe(true)
		await body.cancel()
	})

	it("preserves explicit caller cancellation rather than retrying it as a transport deadline", async () => {
		vi.useFakeTimers()
		const controller = new AbortController()
		const fetcher = vi.fn(
			(_url: unknown, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
						once: true,
					})
				}),
		) as unknown as typeof fetch
		const pending = createClaraClient({ fetcher }).chat.reconnect("chat", controller.signal)
		const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" })
		controller.abort()
		await assertion
		expect(vi.getTimerCount()).toBe(0)
	})
})

describe("Clara client autonomy heartbeat", () => {
	it("loads and saves HEARTBEAT.md through the bounded autonomy endpoint", async () => {
		const fetcher = vi
			.fn()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({ content: "Check the garden.\n", filename: "HEARTBEAT.md", maxBytes: 32_768 }),
					{
						status: 200,
						headers: { "Content-Type": "application/json" },
					},
				),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			) as unknown as typeof fetch
		const client = createClaraClient({ baseUrl: "https://clara.test/", fetcher })

		await expect(client.autonomy.heartbeat.get()).resolves.toMatchObject({ filename: "HEARTBEAT.md" })
		await expect(client.autonomy.heartbeat.save("Notice the weather.\n")).resolves.toEqual({ ok: true })
		expect(fetcher).toHaveBeenNthCalledWith(1, "https://clara.test/api/autonomy/heartbeat", undefined)
		expect(fetcher).toHaveBeenNthCalledWith(2, "https://clara.test/api/autonomy/heartbeat", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ content: "Notice the weather.\n" }),
		})
	})
})

it("sends media tag and people filters as separate exact labels, preserving commas", async () => {
	const fetcher = vi.fn().mockResolvedValue(
		new Response(JSON.stringify({ items: [], total: 0, sizeBytes: 0 }), {
			headers: { "Content-Type": "application/json" },
		}),
	) as unknown as typeof fetch
	const client = createClaraClient({ baseUrl: "https://clara.test/", fetcher })
	await client.media.list({
		tags: ["identity-seed", "warm, calm"],
		keywords: ["calm", "three-quarters"],
		people: ["Clara", "Aristath"],
		limit: 5,
	})
	const url = new URL(vi.mocked(fetcher).mock.calls[0][0] as string)
	expect(url.searchParams.getAll("tags")).toEqual(["identity-seed", "warm, calm"])
	expect(url.searchParams.getAll("people")).toEqual(["Clara", "Aristath"])
	expect(url.searchParams.get("limit")).toBe("5")
	expect(url.searchParams.getAll("keywords")).toEqual(["calm", "three-quarters"])
})

it("returns the canonical history snapshot and forwards retained identity, concurrency precondition and cancellation", async () => {
	const saved = {
		ok: true,
		messages: [
			{
				id: 3,
				session_id: "chat",
				role: "user",
				content: { version: 1, parts: [{ type: "text", text: "Retained" }] },
				created_at: 1,
			},
		],
		reactions: { 3: "heart" },
	}
	const fetcher = vi
		.fn()
		.mockResolvedValue(
			new Response(JSON.stringify(saved), { headers: { "Content-Type": "application/json" } }),
		) as unknown as typeof fetch
	const signal = new AbortController().signal
	await expect(
		createClaraClient({ fetcher }).sessions.replaceMessages(
			"chat",
			[{ id: 3, role: "user", content: "Retained" }],
			9,
			signal,
		),
	).resolves.toEqual(saved)
	expect(fetcher).toHaveBeenCalledWith("/api/sessions/chat/messages", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ messages: [{ id: 3, role: "user", content: "Retained" }], expectedLastMessageId: 9 }),
		signal,
	})
})

it("preserves SFX replay duration, cancellation and scoped stop identifiers", async () => {
	const fetcher = vi
		.fn()
		.mockImplementation(() =>
			Promise.resolve(
				new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } }),
			),
		) as unknown as typeof fetch
	const client = createClaraClient({ fetcher })
	const controller = new AbortController()
	const playbackId = "7aba3c48-bfc7-4e34-8abd-325d2f38eeed"
	await client.audio.playSounds("fast-breathing", undefined, {
		duration: "20s",
		playbackId,
		signal: controller.signal,
	})
	const request = vi.mocked(fetcher).mock.calls[0][1]!
	expect(JSON.parse(request.body as string)).toEqual({ sequence: "fast-breathing", duration: "20s", playbackId })
	expect(request.signal).toBe(controller.signal)
	await client.audio.stopSounds(playbackId)
	expect(vi.mocked(fetcher).mock.calls[1][0]).toBe(`/api/audio/sounds/playback/${playbackId}`)
})
