import { afterEach, describe, expect, it, vi } from "vitest"
import { generateSpeech, speechVoices } from "./tts"

const fetchMock = vi.fn<typeof fetch>()
const input = { input: "Hello", mode: "design", language: "English", instructions: "Warmly." } as const
afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
	vi.resetAllMocks()
})
const setup = () => vi.stubGlobal("fetch", fetchMock)
describe("Qwen speech integration", () => {
	it("submits once, passes cancellation and accepts only a WAV result", async () => {
		setup()
		const wav = Buffer.alloc(44)
		wav.write("RIFF")
		wav.write("WAVE", 8)
		fetchMock.mockResolvedValue(
			new Response(wav, {
				headers: { "content-type": "audio/wav", "x-tts-metadata": JSON.stringify({ finish_reason: "stop" }) },
			}),
		)
		const signal = new AbortController().signal
		expect(await generateSpeech(input, signal)).toEqual({ audio: wav, metadata: { finish_reason: "stop" } })
		expect(fetchMock).toHaveBeenCalledTimes(1)
		expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:8893/v1/audio/speech")
		expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toEqual(input)
		expect(fetchMock.mock.calls[0][1]!.signal).toBeInstanceOf(AbortSignal)
	})
	it.each([
		new Response("busy", { status: 409 }),
		new Response("not wav", { headers: { "content-type": "audio/wav" } }),
		new Response("json", { headers: { "content-type": "application/json" } }),
	])("rejects failures without retrying", async (response) => {
		setup()
		fetchMock.mockResolvedValue(response)
		await expect(generateSpeech(input)).rejects.toThrow()
		expect(fetchMock).toHaveBeenCalledTimes(1)
	})
	it("honors an already cancelled request and invalid timeout before submission", async () => {
		setup()
		await expect(generateSpeech(input, AbortSignal.abort())).rejects.toThrow()
		vi.stubEnv("TTS_TIMEOUT_MS", "invalid")
		await expect(generateSpeech(input)).rejects.toThrow("TTS_TIMEOUT_MS")
		expect(fetchMock).not.toHaveBeenCalled()
	})
	it("fetches voice metadata from the configured backend", async () => {
		setup()
		vi.stubEnv("TTS_BASE_URL", "http://tts:8893/")
		fetchMock.mockResolvedValue(Response.json({ modes: ["design", "custom", "clone"] }))
		expect(await speechVoices()).toEqual({ modes: ["design", "custom", "clone"] })
		expect(fetchMock.mock.calls[0][0]).toBe("http://tts:8893/v1/voices")
	})
})
