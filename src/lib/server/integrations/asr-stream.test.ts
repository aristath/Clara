import { afterEach, describe, expect, it } from "vitest"
import { WebSocketServer } from "ws"
import { openRecognitionStream, streamTranscript } from "./asr-stream"

let server: WebSocketServer | null = null
const original = process.env.ASR_BASE_URL
afterEach(async () => {
	if (original === undefined) delete process.env.ASR_BASE_URL
	else process.env.ASR_BASE_URL = original
	if (server) {
		for (const socket of server.clients) socket.terminate()
		await new Promise<void>((done) => server!.close(() => done()))
	}
	server = null
})
async function backend() {
	server = new WebSocketServer({ port: 0, host: "127.0.0.1" })
	await new Promise<void>((done) => server!.once("listening", done))
	const address = server.address()
	if (typeof address !== "object" || !address) throw new Error("Missing address")
	process.env.ASR_BASE_URL = `http://127.0.0.1:${address.port}`
	return server
}
const event = { type: "final", text: "Καλημέρα", language: "Greek", durationMs: 1200, model: "Qwen3-ASR-0.6B" }
describe("incremental recognition transport", () => {
	it("queues only the ready handshake, sends PCM before finish and delivers revisable partials", async () => {
		const backendServer = await backend(),
			received: Buffer[] = [],
			partials: string[] = []
		let finished = false
		backendServer.on("connection", (socket, request) => {
			expect(request.url).toBe("/v1/asr/stream")
			socket.on("message", (bytes, binary) => {
				if (binary) {
					expect(finished).toBe(false)
					received.push(Buffer.from(bytes as Buffer))
					socket.send(JSON.stringify({ ...event, type: "partial", text: "Καλη" }))
					return
				}
				if (!Buffer.isBuffer(bytes)) throw new Error("Expected wire buffer")
				const value = JSON.parse(bytes.toString("utf8")) as { type?: string }
				if (value.type === "finish") {
					finished = true
					socket.send(JSON.stringify(event))
				} else {
					expect(value).toMatchObject({ language: "Greek", chunk_seconds: 1 })
					socket.send(JSON.stringify({ type: "ready", model: event.model }))
				}
			})
		})
		const session = openRecognitionStream({ language: "Greek" }, undefined, (value) => partials.push(value.text))
		session.write(Buffer.alloc(2560, 3))
		session.write(Buffer.alloc(1280, 4))
		const result = await session.finish()
		expect(Buffer.concat(received)).toEqual(Buffer.concat([Buffer.alloc(2560, 3), Buffer.alloc(1280, 4)]))
		expect(partials).toEqual(["Καλη", "Καλη"])
		expect(streamTranscript(result)).toMatchObject({
			transcript: "Καλημέρα",
			language: "el",
			transcriptionStatus: "complete",
			transcriptionModel: "Qwen3-ASR-0.6B",
		})
	})
	it("bounds queued audio before an unavailable engine becomes ready", async () => {
		await backend()
		const session = openRecognitionStream()
		for (let i = 0; i < 9; i++) session.write(Buffer.alloc(32000))
		await expect(session.result).rejects.toThrow(/ready in time/)
	})
	it("aborts the WebSocket and reports cancellation without a final transcript", async () => {
		await backend()
		const controller = new AbortController(),
			session = openRecognitionStream({}, controller.signal)
		controller.abort()
		await expect(session.result).rejects.toThrow(/cancelled/)
	})
	it("does not accept a malformed or unsolicited final transcript", async () => {
		const backendServer = await backend()
		backendServer.on("connection", (socket) =>
			socket.on("message", () => {
				socket.send(JSON.stringify({ type: "ready", model: event.model }))
				socket.send(JSON.stringify({ ...event, durationMs: -1 }))
			}),
		)
		const session = openRecognitionStream()
		await expect(session.result).rejects.toThrow(/Invalid ASR transcript/)
	})
	it("rejects a model change within a streaming session", async () => {
		const backendServer = await backend()
		backendServer.on("connection", (socket) =>
			socket.on("message", () => {
				socket.send(JSON.stringify({ type: "ready", model: "Qwen3-ASR-0.6B" }))
				socket.send(JSON.stringify({ ...event, model: "Qwen3-ASR-1.7B" }))
			}),
		)
		const session = openRecognitionStream()
		await expect(session.finish()).rejects.toThrow(/Invalid ASR transcript/)
	})
})
