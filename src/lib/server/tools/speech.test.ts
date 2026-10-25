import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { speechTools } from "./speech"
import { createSpeechClonePrompt, prepareSpeech, speechAudio, speechVoices } from "../integrations/tts"
import { getAsset, getAssetPath, saveAssetBuffer } from "../chat/assets"
import { readFile, stat } from "node:fs/promises"
import { playSpeech } from "../integrations/speech-replay"
import { playSpeechOnDisplay } from "../display/client"
import { loadDeviceSettings } from "../core/settings"

vi.mock("../integrations/tts", () => ({
	prepareSpeech: vi.fn(),
	speechAudio: vi.fn(),
	createSpeechClonePrompt: vi.fn(),
	speechVoices: vi.fn(),
}))
vi.mock("../chat/assets", () => ({ getAsset: vi.fn(), getAssetPath: vi.fn(), saveAssetBuffer: vi.fn() }))
vi.mock("node:fs/promises", () => ({ stat: vi.fn(), readFile: vi.fn() }))
vi.mock("../integrations/speech-replay", () => ({ playSpeech: vi.fn() }))
vi.mock("../display/client", () => ({ playSpeechOnDisplay: vi.fn() }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn(() => ({})) }))
const speech = speechTools.find((tool) => tool.name === "generate_speech")!
beforeEach(() => {
	vi.mocked(playSpeech).mockResolvedValue({ finish_reason: "stop" })
	vi.mocked(prepareSpeech).mockImplementation((input) => Promise.resolve({ ...input, seed: 7 }))
	vi.mocked(createSpeechClonePrompt).mockResolvedValue(Buffer.from('{"format":"clara-qwen3-tts-clone-v1"}'))
	vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
	vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: true } as ReturnType<typeof loadDeviceSettings>)
})
afterEach(() => vi.resetAllMocks())

describe("speech tools", () => {
	it("returns chat speech as message-owned replay data without a media asset", async () => {
		const result = await speech.execute({ text: "Hello from this chat." }, { sessionId: "chat" })
		expect(result).toMatchObject({
			ok: true,
			data: { speech: true },
			attachments: [{ transcript: "Hello from this chat.", speech: { mode: "custom", language: "English" } }],
		})
		expect(saveAssetBuffer).not.toHaveBeenCalled()
	})
	it("embeds a compact clone prompt rather than the reference recording", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		vi.mocked(createSpeechClonePrompt).mockResolvedValue(Buffer.from('{"format":"clara-qwen3-tts-clone-v1"}'))
		await speech.execute(
			{ text: "Hi", mode: "clone", reference_path: "/ref.wav", x_vector_only_mode: true },
			{ sessionId: "chat" },
		)
		expect(prepareSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ voice_clone_prompt: { format: "clara-qwen3-tts-clone-v1" } }),
			undefined,
		)
		expect(vi.mocked(prepareSpeech).mock.calls[0][0]).not.toHaveProperty("reference_audio")
		expect(saveAssetBuffer).not.toHaveBeenCalled()
	})
	it("forwards every supported generation control including coerced numeric and boolean representations", async () => {
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "audio-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({
			text: "Hello",
			do_sample: false,
			top_k: "0",
			top_p: 0.8,
			temperature: 0.7,
			repetition_penalty: 1.1,
			max_new_tokens: 4096,
		})
		expect(prepareSpeech).toHaveBeenCalledWith(
			expect.objectContaining({
				do_sample: false,
				top_k: 0,
				top_p: 0.8,
				temperature: 0.7,
				repetition_penalty: 1.1,
				max_new_tokens: 4096,
			}),
			undefined,
		)
	})
	it.each([
		{ top_p: 0 },
		{ top_p: 1.1 },
		{ temperature: 0 },
		{ repetition_penalty: -1 },
		{ top_k: -1 },
		{ top_k: 1.5 },
		{ max_new_tokens: 8193 },
		{ max_new_tokens: 1 },
		{ do_sample: "unknown" },
	])("rejects invalid generation controls before inference: %j", async (controls) => {
		await expect(speech.execute({ text: "Hello", ...controls })).rejects.toThrow()
		expect(prepareSpeech).not.toHaveBeenCalled()
	})
	it("clones using speaker embedding only without requiring a transcript", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({ text: "Hello", mode: "clone", reference_path: "/ref.wav", x_vector_only_mode: true })
		expect(prepareSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ voice_clone_prompt: { format: "clara-qwen3-tts-clone-v1" } }),
			undefined,
		)
	})
	it("creates an owned JSON prompt and loads it for reuse without resubmitting reference audio", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		vi.mocked(createSpeechClonePrompt).mockResolvedValue(Buffer.from('{"format":"clone"}'))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "prompt-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await speechTools[2].execute({ reference_path: "/ref.wav", reference_text: "Hello" })
		expect(result).toMatchObject({ ok: true, data: { voice_clone_prompt: "prompt-1" } })
		expect(playSpeech).not.toHaveBeenCalled()
		vi.mocked(getAsset).mockReturnValue({ mimeType: "application/vnd.clara.voice-clone-prompt+json" } as ReturnType<
			typeof getAsset
		>)
		vi.mocked(getAssetPath).mockReturnValue("/owned/prompt.json")
		vi.mocked(readFile).mockResolvedValue(Buffer.from('{"format":"clone"}'))
		await speech.execute({ text: "Again", mode: "clone", voice_clone_prompt: "prompt-1" })
		expect(prepareSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ voice_clone_prompt: { format: "clone" } }),
			undefined,
		)
		await expect(
			speech.execute({
				text: "Again",
				mode: "clone",
				voice_clone_prompt: "prompt-1",
				reference_path: "/ref.wav",
			}),
		).rejects.toThrow(/replaces/)
		vi.mocked(getAsset).mockReturnValue(null)
		await expect(
			speech.execute({ text: "Again", mode: "clone", voice_clone_prompt: "another-user" }),
		).rejects.toThrow(/owned/)
	})
	it("saves batch recipes in order and stops after a later preparation failure", async () => {
		vi.mocked(prepareSpeech)
			.mockImplementationOnce((input) => Promise.resolve(input))
			.mockRejectedValueOnce(new Error("Backend unavailable"))
		const result = await speech.execute({ text: ["One", "Two"], voice: ["Serena", "Ryan"], filename: "batch.json" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "saved", transcript: "One" }] })
		expect((result as { text: string }).text).toContain("Batch stopped after 1")
		expect(saveAssetBuffer).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ filename: "batch-1.json" }),
		)
		await expect(speech.execute({ text: ["One", "Two"], voice: ["Serena", "Ryan", "Aiden"] })).rejects.toThrow(
			/match/,
		)
	})
	it("saves a replay recipe with the actual seed before playback and delivers its transcript", async () => {
		const signal = new AbortController().signal
		const result = await speech.execute({ text: "Hello from Clara." }, { signal })
		const [bytes, options] = vi.mocked(saveAssetBuffer).mock.calls[0]
		expect(JSON.parse(bytes.toString())).toMatchObject({
			text: "Hello from Clara.",
			mode: "custom",
			language: "English",
		})
		expect(options).toMatchObject({ filename: "clara-speech.json", mimeType: "audio/vnd.clara.speech+json" })
		expect(playSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ text: "Hello from Clara." }),
			signal,
			expect.any(Object),
		)
		expect(result).toMatchObject({
			ok: true,
			data: { played: true },
			attachments: [{ assetId: "saved", transcript: "Hello from Clara." }],
		})
		expect(vi.mocked(saveAssetBuffer).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(playSpeech).mock.invocationCallOrder[0],
		)
	})
	it("retains a recipe after playback failure without claiming success or automatically retrying", async () => {
		vi.mocked(playSpeech).mockRejectedValue(new Error("Output disconnected"))
		const result = await speech.execute({ text: "Hello" })
		expect(result).toMatchObject({ ok: false, data: { played: false }, attachments: [{ assetId: "saved" }] })
		expect((result as { text: string }).text).toContain("Output disconnected")
		expect(playSpeech).toHaveBeenCalledTimes(1)
	})
	it("keeps an explicit Stop distinct from completed playback", async () => {
		vi.mocked(playSpeech).mockRejectedValue(new Error("Playback stopped"))
		expect(await speech.execute({ text: "Hello" })).toMatchObject({ ok: true, data: { played: false } })
	})
	it("saves a recipe without synthesis when automatic playback is disabled", async () => {
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: false } as ReturnType<typeof loadDeviceSettings>)
		expect(await speech.execute({ text: "Hello" })).toMatchObject({ ok: true, data: { played: false } })
		expect(playSpeech).not.toHaveBeenCalled()
		expect(saveAssetBuffer).toHaveBeenCalledTimes(1)
	})
	it("lists the installed backend voices", async () => {
		vi.mocked(speechVoices).mockResolvedValue({ voices: ["Serena"] })
		expect(await speechTools[0].execute({})).toContain('{"voices":["Serena"]}')
	})
	it.each([
		{ text: "" },
		{ text: "a".repeat(2001) },
		{ text: "hi", mode: "unknown" },
		{ text: "hi", mode: "clone" },
		{ text: "hi", mode: "clone", reference_path: "/ref.wav", reference_text: "hi", instructions: "fast" },
		{ text: "hi", mode: "design", instructions: "gentle", voice: "Ryan" },
		{ text: "hi", reference_path: "/ref.wav" },
		{ text: "hi", filename: "../out.wav" },
		{ text: "hi", instructions: "a".repeat(1001) },
	])("rejects unsupported inputs before inference: %j", async (args) => {
		await expect(speech.execute(args)).rejects.toThrow()
		expect(prepareSpeech).not.toHaveBeenCalled()
	})
	it("forwards a bounded local reference as bytes for cloning, rather than a URL", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "clone-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({ text: "Hello", mode: "clone", reference_path: "/ref.wav", reference_text: "Reference" })
		expect(prepareSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ mode: "clone", voice_clone_prompt: { format: "clara-qwen3-tts-clone-v1" } }),
			undefined,
		)
	})
	it("regenerates a saved designed recipe as a bounded clone reference in memory", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 100, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(
			Buffer.from(
				JSON.stringify({
					text: "Reference",
					mode: "design",
					language: "English",
				}),
			),
		)
		vi.mocked(speechAudio).mockImplementation(async function* () {
			yield await Promise.resolve(Buffer.alloc(48000))
			return {}
		})
		await speech.execute({
			text: "Hello",
			mode: "clone",
			reference_path: "/owned/design.json",
			reference_text: "Reference",
		})
		const encoded = vi.mocked(createSpeechClonePrompt).mock.calls[0][0].reference_audio!
		const reference = Buffer.from(encoded, "base64")
		expect(reference.toString("ascii", 0, 4)).toBe("RIFF")
		expect(reference.length).toBe(48044)
		// Only the recipe, rather than the temporary reference PCM, is saved.
		expect(saveAssetBuffer).toHaveBeenCalledTimes(1)
		expect(vi.mocked(saveAssetBuffer).mock.calls[0][1].mimeType).toBe("audio/vnd.clara.speech+json")
	})
	it("does not synthesize after cancellation or retry after a storage failure", async () => {
		await expect(speech.execute({ text: "hi" }, { signal: AbortSignal.abort() })).rejects.toThrow()
		expect(prepareSpeech).not.toHaveBeenCalled()
		vi.mocked(saveAssetBuffer).mockRejectedValue(new Error("Disk full"))
		await expect(speech.execute({ text: "hi" })).rejects.toThrow("Disk full")
		expect(playSpeech).not.toHaveBeenCalled()
	})
})

it("saves narration without automatic playback for a strip child", async () => {
	vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "narration" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
	vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: true } as ReturnType<typeof loadDeviceSettings>)
	const tool = speechTools.find((item) => item.name === "generate_speech")!
	const result = await tool.execute(
		{ text: "A quiet afternoon", mode: "custom", voice: "Sohee", instructions: "Speak softly." },
		{ mediaGenerationOnly: true },
	)
	expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "narration" }] })
	expect(playSpeech).not.toHaveBeenCalled()
})

it("routes speech to the phone and respects automatic playback", async () => {
	vi.mocked(playSpeechOnDisplay).mockResolvedValue({ output: "phone", finish_reason: "stop" })
	await speech.execute({ text: "Hello", output: "phone" }, { sessionId: "chat" })
	expect(playSpeechOnDisplay).toHaveBeenCalledTimes(1)
	expect(playSpeech).not.toHaveBeenCalled()
	vi.mocked(playSpeechOnDisplay).mockClear()
	vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: false } as ReturnType<typeof loadDeviceSettings>)
	await speech.execute({ text: "Hello", output: "phone" }, { sessionId: "chat" })
	expect(playSpeechOnDisplay).not.toHaveBeenCalled()
	await expect(speech.execute({ text: "Hello", output: "invented" })).rejects.toThrow()
})
