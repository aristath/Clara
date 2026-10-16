import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { speechTools } from "./higgs-speech"
import { generateHiggsSpeech, higgsSpeechInfo } from "../integrations/higgs-tts"
import { saveAssetBuffer } from "../chat/assets"
import { readFile, stat } from "node:fs/promises"
import { playAudioAsset } from "../integrations/audio-output"
import { loadDeviceSettings } from "../core/settings"
vi.mock("../integrations/higgs-tts", () => ({ generateHiggsSpeech: vi.fn(), higgsSpeechInfo: vi.fn() }))
vi.mock("../chat/assets", () => ({ saveAssetBuffer: vi.fn() }))
vi.mock("node:fs/promises", () => ({ stat: vi.fn(), readFile: vi.fn() }))
vi.mock("../integrations/audio-output", () => ({ playAudioAsset: vi.fn() }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn() }))
const speech = speechTools.find((tool) => tool.name === "generate_higgs_speech")!
beforeEach(() => {
	vi.mocked(generateHiggsSpeech).mockResolvedValue({
		audio: Buffer.from("wav"),
		metadata: { finish_reason: "stop", generated_steps: 100 },
	})
	vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "audio-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
	vi.mocked(loadDeviceSettings).mockReturnValue({} as ReturnType<typeof loadDeviceSettings>)
})
afterEach(() => vi.resetAllMocks())
describe("Higgs speech", () => {
	it("passes every native control and raw tags unchanged, preserving metadata and a readable transcript", async () => {
		const signal = new AbortController().signal
		const result = await speech.execute(
			{
				text: "Hello <|prosody:pause|> there.",
				emotion: "amusement",
				style: "whispering",
				prosody: ["pitch_low", "expressive_high"],
				use_default_reference: "False",
				temperature: "0",
				top_p: 1,
				top_k: "0",
				max_new_tokens: 512,
				seed: 42,
				reference_codes: [[1, 2, 3, 4, 5, 6, 7, 8]],
				reference_text: "Reference.",
			},
			{ signal },
		)
		expect(generateHiggsSpeech).toHaveBeenCalledWith(
			{
				input: "Hello <|prosody:pause|> there.",
				emotion: "amusement",
				style: "whispering",
				prosody: ["pitch_low", "expressive_high"],
				use_default_reference: false,
				temperature: 0,
				top_p: 1,
				top_k: 0,
				max_new_tokens: 512,
				seed: 42,
				reference_codes: [[1, 2, 3, 4, 5, 6, 7, 8]],
				reference_text: "Reference.",
			},
			signal,
		)
		expect(result).toMatchObject({
			ok: true,
			data: { finish_reason: "stop", generated_steps: 100 },
			attachments: [{ assetId: "audio-1", transcript: "Hello  there." }],
		})
		const provenance = vi.mocked(saveAssetBuffer).mock.calls[0][1].provenance
		expect(provenance?.tool).toBe("generate_higgs_speech")
		expect(provenance?.parameters).toMatchObject({ generation: { finish_reason: "stop", generated_steps: 100 } })
		expect(playAudioAsset).toHaveBeenCalledWith("audio-1", signal)
	})
	it("transfers bounded local reference bytes and leaves transcript optional", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		await speech.execute({ text: "Hello", reference_path: "/ref.wav" })
		expect(generateHiggsSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ reference_audio: "cmVm" }),
			undefined,
		)
	})
	it.each([
		{ emotion: "happy" },
		{ emotion: "affection" },
		{ emotion: "longing" },
		{ emotion: "arousal" },
		{ text: "<|emotion:affection|>Hello" },
		{ text: "<|emotion:longing|>Hello" },
		{ text: "<|emotion:arousal|>Hello" },
		{ style: "gentle" },
		{ prosody: ["pause"] },
		{ temperature: -1 },
		{ top_p: 0 },
		{ top_p: 2 },
		{ top_k: 1.5 },
		{ seed: -1 },
		{ max_new_tokens: 8193 },
		{ reference_codes: [[1]] },
		{ reference_codes: [Array(8).fill(1024)] },
		{ reference_path: "ref.wav", reference_codes: [Array(8).fill(1)] },
		{ use_default_reference: false, reference_text: "Unused" },
		{ filename: "../out.wav" },
		{ mode: "custom" },
		{ instructions: "whisper" },
	])("rejects invalid or retired options before generation: %j", async (options) => {
		await expect(speech.execute({ text: "Hello", ...options })).rejects.toThrow()
		expect(generateHiggsSpeech).not.toHaveBeenCalled()
	})
	it("keeps partial audio with a length warning instead of discarding it or retrying", async () => {
		vi.mocked(generateHiggsSpeech).mockResolvedValue({
			audio: Buffer.from("wav"),
			metadata: { finish_reason: "length" },
		})
		const result = await speech.execute({ text: "A long passage" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "audio-1" }] })
		expect(typeof result === "string" ? result : result.text).toContain("may be incomplete")
		expect(generateHiggsSpeech).toHaveBeenCalledTimes(1)
	})
	it("retains saved audio if playback fails without regenerating", async () => {
		vi.mocked(playAudioAsset).mockRejectedValue(new Error("Disconnected"))
		const result = await speech.execute({ text: "Hello" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "audio-1" }] })
		expect(typeof result === "string" ? result : result.text).toContain("Disconnected")
		expect(generateHiggsSpeech).toHaveBeenCalledTimes(1)
	})
	it("does not play generated media-only audio", async () => {
		await speech.execute({ text: "Hello" }, { mediaGenerationOnly: true })
		expect(playAudioAsset).not.toHaveBeenCalled()
	})
	it("honors disabled autoplay", async () => {
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: false } as ReturnType<typeof loadDeviceSettings>)
		await speech.execute({ text: "Hello" })
		expect(playAudioAsset).not.toHaveBeenCalled()
	})
	it("reports a storage failure without resubmitting generation", async () => {
		vi.mocked(saveAssetBuffer).mockRejectedValue(new Error("disk"))
		await expect(speech.execute({ text: "Hello" })).rejects.toThrow(/Do not generate a duplicate/)
		expect(generateHiggsSpeech).toHaveBeenCalledTimes(1)
	})
	it("serves the usage guide with current controls instead of deployment metadata, without generation", async () => {
		const signal = new AbortController().signal
		vi.mocked(readFile).mockResolvedValue(Buffer.from('# Generate speech\n\nExample: {"text":"Hello."}'))
		vi.mocked(higgsSpeechInfo).mockResolvedValue({
			model: "Higgs",
			models: { revision: "deployment-only-revision" },
			gpu: "deployment-only-device",
			default_voice: "English female",
			generation_defaults: { temperature: 0.8 },
			emotions: ["amusement"],
		})
		const result = await speechTools.find((t) => t.name === "higgs_speech_info")!.execute({}, { signal })
		expect(result).toContain('Example: {"text":"Hello."}')
		expect(result).toContain('"amusement"')
		expect(result).toContain('"temperature": 0.8')
		expect(result).not.toContain("deployment-only")
		expect(readFile).toHaveBeenCalledWith(expect.stringMatching(/docs\/higgs-tts\.md$/), "utf8")
		expect(higgsSpeechInfo).toHaveBeenCalledWith(signal)
		expect(generateHiggsSpeech).not.toHaveBeenCalled()
	})
})
