import runtime from "../core/runtime-config"
const original = structuredClone(runtime)
import { afterEach, describe, expect, it, vi } from "vitest"
import { speechAudio, speechVoices } from "./tts"
async function generateSpeech(
	input: Parameters<typeof speechAudio>[0],
	signal?: AbortSignal,
	receive?: (pcm: Buffer) => Promise<void>,
) {
	const source = speechAudio(input, signal)
	for (;;) {
		const item = await source.next()
		if (item.done) return { metadata: item.value }
		await receive?.(item.value)
	}
}
const fetchMock = vi.fn<typeof fetch>()
const input = { input: "Hello", mode: "design", language: "English", instructions: "Warmly." } as const
const metadata = { device: "cpu", sample_rate: 24000, finish_reason: "stop" }
const audio = JSON.stringify({ type: "audio", pcm: Buffer.from([1, 0, 2, 0]).toString("base64") }) + "\n"
const done = JSON.stringify({ type: "done", metadata }) + "\n"
function setup(body = audio + done) {
	vi.stubGlobal("fetch", fetchMock)
	fetchMock.mockResolvedValue(new Response(body, { headers: { "content-type": "application/x-ndjson" } }))
}
afterEach(() => {
	Object.assign(runtime.services, original.services)
	Object.assign(runtime.media, original.media)
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
	vi.resetAllMocks()
})
describe("CPU streaming speech", () => {
	it("submits once, streams PCM and returns only completion metadata", async () => {
		setup()
		const received = vi.fn(() => Promise.resolve())
		const signal = new AbortController().signal
		const result = await generateSpeech(input, signal, received)
		expect(received).toHaveBeenCalledWith(Buffer.from([1, 0, 2, 0]))
		expect(result).not.toHaveProperty("audio")
		expect(result.metadata).toEqual(metadata)
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:8898/v1/audio/speech/stream")
		expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toEqual(input)
	})
	it("delivers audio before the completion event arrives, across split network frames", async () => {
		let controller!: ReadableStreamDefaultController<Uint8Array>
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				controller = c
			},
		})
		vi.stubGlobal("fetch", fetchMock)
		fetchMock.mockResolvedValue(new Response(stream, { headers: { "content-type": "application/x-ndjson" } }))
		const received = vi.fn(() => Promise.resolve())
		const pending = generateSpeech(input, undefined, received)
		controller.enqueue(new TextEncoder().encode(audio.slice(0, 8)))
		controller.enqueue(new TextEncoder().encode(audio.slice(8)))
		await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1))
		controller.enqueue(new TextEncoder().encode(done))
		controller.close()
		expect((await pending).metadata).toEqual(metadata)
	})
	it.each([
		audio,
		done,
		audio + '{"type":"error","error":"decoder failed"}\n',
		audio + done + audio,
		'{"type":"audio","pcm":"!!!"}\n',
	])("rejects incomplete, failed or malformed streams without retrying", async (body) => {
		setup(body)
		await expect(generateSpeech(input)).rejects.toThrow()
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})
	it("checks cancellation and timeout configuration before submitting", async () => {
		setup()
		await expect(generateSpeech(input, AbortSignal.abort())).rejects.toThrow()
		runtime.media.ttsTimeoutMs = 0
		await expect(generateSpeech(input)).rejects.toThrow("ttsTimeoutMs")
		expect(fetchMock).not.toHaveBeenCalled()
	})
	it("reads capabilities from the configured CPU backend", async () => {
		setup()
		runtime.services.ttsBaseUrl = "http://tts:8898/"
		fetchMock.mockResolvedValue(Response.json({ device: "cpu", streaming: true }))
		expect(await speechVoices()).toEqual({ device: "cpu", streaming: true })
		expect(fetchMock.mock.calls[0][0]).toBe("http://tts:8898/v1/voices")
	})
})
