import { afterEach, describe, expect, it, vi } from "vitest"
import { createSpeechClonePrompt, generateSpeech, speechVoices } from "./tts"

const fetchMock = vi.fn<typeof fetch>()
const input = { input: "Hello", mode: "custom", language: "Auto" } as const
afterEach(() => {
	vi.unstubAllGlobals()
	vi.unstubAllEnvs()
	vi.resetAllMocks()
})
const setup = () => vi.stubGlobal("fetch", fetchMock)
describe("Qwen speech integration", () => {
	it("creates a reusable prompt with bounded JSON delivery and no retries", async () => {
		setup()
		fetchMock.mockResolvedValue(Response.json({ format: "clara-qwen3-tts-clone-v1" }))
		const reference = { reference_audio: "audio", x_vector_only_mode: true }
		expect(JSON.parse((await createSpeechClonePrompt(reference)).toString())).toEqual({
			format: "clara-qwen3-tts-clone-v1",
		})
		expect(fetchMock.mock.calls[0][0]).toBe("http://127.0.0.1:8893/v1/voice-clone-prompt")
		expect(JSON.parse(fetchMock.mock.calls[0][1]!.body as string)).toEqual(reference)
		fetchMock.mockResolvedValue(new Response("busy", { status: 409 }))
		await expect(createSpeechClonePrompt(reference)).rejects.toThrow(/409/)
		expect(fetchMock).toHaveBeenCalledTimes(2)
	})
	it("submits once, passes cancellation and accepts only a WAV result", async () => {
		setup()
		const wav = Buffer.alloc(44)
		wav.write("RIFF")
		wav.write("WAVE", 8)
		fetchMock.mockResolvedValue(new Response(wav, { headers: { "content-type": "audio/wav" } }))
		const signal = new AbortController().signal
		expect(await generateSpeech(input, signal)).toEqual(wav)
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
		fetchMock.mockResolvedValue(Response.json({ voices: ["Serena"] }))
		expect(await speechVoices()).toEqual({ voices: ["Serena"] })
		expect(fetchMock.mock.calls[0][0]).toBe("http://tts:8893/v1/voices")
	})
})
