import { afterEach, describe, expect, it, vi } from "vitest"
import { recognitionTools } from "./recognition"
import { listenToSpeech } from "../audio/listen"
import { transcribeAudio } from "../audio/transcription"
import { getBuiltinToolDefinitions } from "./registry"

vi.mock("../integrations/audio-input", () => ({ audioInputs: vi.fn() }))
vi.mock("../audio/listen", () => ({ listenToSpeech: vi.fn() }))
vi.mock("../integrations/asr", () => ({ recognitionStatus: vi.fn() }))
vi.mock("../audio/transcription", () => ({
	transcribeAudio: vi.fn(),
}))
afterEach(() => vi.resetAllMocks())
const transcribe = recognitionTools.find((t) => t.name === "transcribe_audio")!
const listen = recognitionTools.find((t) => t.name === "listen_to_speech")!

describe("Qwen speech recognition tools", () => {
	it("documents all arguments and never claims word-level timestamps", () => {
		for (const name of ["speech_inputs", "transcribe_audio", "listen_to_speech"]) {
			const definition = getBuiltinToolDefinitions().find(
				(t) => t.type === "function" && t.function.name === name,
			)!
			if (definition.type !== "function") throw new Error("Tool missing")
			expect(definition.function.description).toBeTruthy()
			for (const value of Object.values(definition.function.parameters?.properties ?? {}) as {
				description: string
			}[])
				expect(value.description).toMatch(/Optional|Conditionally required/)
		}
	})
	it("accepts an owned asset with context, language and numeric token strings", async () => {
		vi.mocked(transcribeAudio).mockResolvedValue({
			transcript: "Καλημέρα",
			language: "Greek",
			durationMs: 1000,
			transcriptionModel: "Qwen3-ASR-0.6B",
			transcriptionStatus: "complete",
			segments: [{ startMs: 0, endMs: 1000, text: "Καλημέρα" }],
		})
		await transcribe.execute({
			asset_id: "owned",
			language: "Greek",
			context: "Clara".repeat(1000),
			max_new_tokens: "16000",
		})
		expect(transcribeAudio).toHaveBeenCalledWith(
			{ assetId: "owned", audioPath: undefined },
			{ language: "Greek", context: "Clara".repeat(1000), max_new_tokens: 16000 },
			undefined,
		)
	})
	it.each([
		{ asset_id: "owned", max_new_tokens: 0 },
		{ asset_id: "owned", max_new_tokens: 1.5 },
	])("rejects ambiguous or invalid inputs before transcription", async (args) => {
		await expect(transcribe.execute(args)).rejects.toThrow()
		expect(transcribeAudio).not.toHaveBeenCalled()
	})
	it("retains the recording for a retry without attaching it when the GPU is busy", async () => {
		vi.mocked(listenToSpeech).mockResolvedValue({
			asset: { id: "saved" } as Awaited<ReturnType<typeof listenToSpeech>>["asset"],
			device: "jabra",
			microphone: "Jabra",
			durationMs: 5000,
			peak: 0.3,
			transcript: null,
			error: "B60 is busy",
		})
		vi.mocked(transcribeAudio).mockRejectedValue(new Error("B60 is busy"))
		const result = await listen.execute({})
		expect(result).toMatchObject({
			ok: true,
			data: { asset_id: "saved", transcriptionStatus: "error" },
		})
		expect(result).not.toHaveProperty("attachments")
		expect(listenToSpeech).toHaveBeenCalledTimes(1)
	})
	it("forwards cancellation and recognition options to concurrent capture/transcription", async () => {
		const controller = new AbortController()
		vi.mocked(listenToSpeech).mockResolvedValue({
			asset: { id: "saved" } as Awaited<ReturnType<typeof listenToSpeech>>["asset"],
			device: "jabra",
			microphone: "Jabra",
			durationMs: 5000,
			peak: 0.3,
			error: null,
			transcript: {
				transcript: "Hello",
				language: "en",
				durationMs: 5000,
				transcriptionModel: "Qwen3-ASR-0.6B",
				transcriptionStatus: "complete",
				segments: [],
			},
		})
		const output = await listen.execute(
			{ duration_seconds: "5", language: "English" },
			{ signal: controller.signal },
		)
		expect(listenToSpeech).toHaveBeenCalledWith(5, undefined, { language: "English" }, controller.signal)
		expect(output).toHaveProperty("text", "Hello")
		expect(output).not.toHaveProperty("attachments")
	})
})
