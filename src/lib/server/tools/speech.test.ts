import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { speechTools } from "./speech"
import { createSpeechClonePrompt, generateSpeech, speechVoices } from "../integrations/tts"
import { getAsset, getAssetPath, saveAssetBuffer } from "../chat/assets"
import { readFile, stat } from "node:fs/promises"
import { playAudioStream } from "../integrations/audio-output"
import { loadDeviceSettings } from "../core/settings"

vi.mock("../integrations/tts", () => ({
	generateSpeech: vi.fn(),
	createSpeechClonePrompt: vi.fn(),
	speechVoices: vi.fn(),
}))
vi.mock("../chat/assets", () => ({ getAsset: vi.fn(), getAssetPath: vi.fn(), saveAssetBuffer: vi.fn() }))
vi.mock("node:fs/promises", () => ({ stat: vi.fn(), readFile: vi.fn() }))
vi.mock("../integrations/audio-output", () => ({ playAudioStream: vi.fn() }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn(() => ({})) }))
const speech = speechTools.find((tool) => tool.name === "generate_speech")!
beforeEach(() => {
	vi.mocked(playAudioStream).mockResolvedValue(undefined)
})
afterEach(() => vi.resetAllMocks())

describe("speech tools", () => {
	it("forwards every supported generation control including coerced numeric and boolean representations", async () => {
		vi.mocked(generateSpeech).mockResolvedValue({ audio: Buffer.from("wav"), metadata: {} })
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
		expect(generateSpeech).toHaveBeenCalledWith(
			expect.objectContaining({
				do_sample: false,
				top_k: 0,
				top_p: 0.8,
				temperature: 0.7,
				repetition_penalty: 1.1,
				max_new_tokens: 4096,
			}),
			undefined,
			expect.any(Function),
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
		expect(generateSpeech).not.toHaveBeenCalled()
	})
	it("clones using speaker embedding only without requiring a transcript", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		vi.mocked(generateSpeech).mockResolvedValue({ audio: Buffer.from("wav"), metadata: {} })
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({ text: "Hello", mode: "clone", reference_path: "/ref.wav", x_vector_only_mode: true })
		expect(generateSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ x_vector_only_mode: true, reference_audio: "cmVm" }),
			undefined,
			expect.any(Function),
		)
	})
	it("creates an owned JSON prompt and loads it for reuse without resubmitting reference audio", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		vi.mocked(createSpeechClonePrompt).mockResolvedValue(Buffer.from('{"format":"clone"}'))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "prompt-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await speechTools[2].execute({ reference_path: "/ref.wav", reference_text: "Hello" })
		expect(result).toMatchObject({ ok: true, data: { voice_clone_prompt: "prompt-1" } })
		expect(playAudioStream).not.toHaveBeenCalled()
		vi.mocked(getAsset).mockReturnValue({ mimeType: "application/vnd.clara.voice-clone-prompt+json" } as ReturnType<
			typeof getAsset
		>)
		vi.mocked(getAssetPath).mockReturnValue("/owned/prompt.json")
		vi.mocked(readFile).mockResolvedValue(Buffer.from('{"format":"clone"}'))
		vi.mocked(generateSpeech).mockResolvedValue({ audio: Buffer.from("wav"), metadata: {} })
		await speech.execute({ text: "Again", mode: "clone", voice_clone_prompt: "prompt-1" })
		expect(generateSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ voice_clone_prompt: { format: "clone" } }),
			undefined,
			expect.any(Function),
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
	it("attaches batch clips in order with per-item voices and keeps earlier output on a later failure", async () => {
		vi.mocked(generateSpeech)
			.mockResolvedValueOnce({ audio: Buffer.from("wav"), metadata: {} })
			.mockRejectedValueOnce(new Error("B60 busy"))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "first" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const result = await speech.execute({
			text: ["One", "Two"],
			mode: "custom",
			voice: ["Serena", "Ryan"],
			language: "English",
			filename: "batch.wav",
		})
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "first", transcript: "One" }] })
		expect((result as { text: string }).text).toContain("Batch stopped after 1")
		expect(generateSpeech).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ input: "Two", voice: "Ryan" }),
			undefined,
			expect.any(Function),
		)
		expect(saveAssetBuffer).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ filename: "batch-1.wav" }),
		)
		await expect(speech.execute({ text: ["One", "Two"], voice: ["Serena", "Ryan", "Aiden"] })).rejects.toThrow(
			/match/,
		)
	})
	it("stores generated audio and carries its transcript to chat attachment delivery", async () => {
		const bytes = Buffer.from("wav")
		vi.mocked(generateSpeech).mockImplementation(async (_input, _signal, receive) => {
			await receive?.(Buffer.from([1, 0]))
			return { audio: bytes, metadata: {} }
		})
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "audio-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const signal = new AbortController().signal
		const result = await speech.execute({ text: "Hello from Clara." }, { signal })
		expect(generateSpeech).toHaveBeenCalledWith(
			{
				input: "Hello from Clara.",
				mode: "custom",
				language: "English",
				instructions: undefined,
				voice_description: undefined,
			},
			signal,
			expect.any(Function),
		)
		expect(saveAssetBuffer).toHaveBeenCalledWith(bytes, {
			filename: "clara-speech.wav",
			mimeType: "audio/wav",
			source: "tool",
			provenance: {
				tool: "generate_speech",
				prompt: "Hello from Clara.",
				job_id: null,
				session_id: null,
				parameters: {
					text: "Hello from Clara.",
					mode: "custom",
					language: "English",
					instructions: null,
					generation: {},
				},
			},
		})
		expect(result).toMatchObject({
			ok: true,
			attachments: [{ assetId: "audio-1", transcript: "Hello from Clara." }],
		})
		expect(playAudioStream).toHaveBeenCalledWith(expect.anything(), signal)
	})
	it("retains the attachment when playback fails and does not regenerate", async () => {
		vi.mocked(generateSpeech).mockImplementation(async (_input, _signal, receive) => {
			await receive?.(Buffer.from([1, 0]))
			return { audio: Buffer.from("wav"), metadata: {} }
		})
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		vi.mocked(playAudioStream).mockRejectedValue(new Error("Output disconnected"))
		const result = await speech.execute({ text: "Hello" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "saved", transcript: "Hello" }] })
		expect((result as { text: string }).text).toContain("Output disconnected")
		expect(generateSpeech).toHaveBeenCalledTimes(1)
	})
	it("does not play when automatic playback is disabled", async () => {
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: false } as ReturnType<typeof loadDeviceSettings>)
		vi.mocked(generateSpeech).mockResolvedValue({ audio: Buffer.from("wav"), metadata: {} })
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({ text: "Hello" })
		expect(playAudioStream).not.toHaveBeenCalled()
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
		expect(generateSpeech).not.toHaveBeenCalled()
	})
	it("forwards a bounded local reference as bytes for cloning, rather than a URL", async () => {
		vi.mocked(stat).mockResolvedValue({ size: 3, isFile: () => true } as Awaited<ReturnType<typeof stat>>)
		vi.mocked(readFile).mockResolvedValue(Buffer.from("ref"))
		vi.mocked(generateSpeech).mockResolvedValue({ audio: Buffer.from("wav"), metadata: {} })
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "clone-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({ text: "Hello", mode: "clone", reference_path: "/ref.wav", reference_text: "Reference" })
		expect(generateSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ mode: "clone", reference_audio: "cmVm", reference_text: "Reference" }),
			undefined,
			expect.any(Function),
		)
	})
	it("does not synthesize after cancellation or retry after a storage failure", async () => {
		await expect(speech.execute({ text: "hi" }, { signal: AbortSignal.abort() })).rejects.toThrow()
		expect(generateSpeech).not.toHaveBeenCalled()
		vi.mocked(generateSpeech).mockResolvedValue({ audio: Buffer.from("wav"), metadata: {} })
		vi.mocked(saveAssetBuffer).mockRejectedValue(new Error("Disk full"))
		await expect(speech.execute({ text: "hi" })).rejects.toThrow("Do not generate a duplicate")
		expect(generateSpeech).toHaveBeenCalledTimes(1)
	})
})

it("saves narration without automatic playback for a strip child", async () => {
	vi.mocked(generateSpeech).mockResolvedValue({ audio: Buffer.from("wav"), metadata: {} })
	vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "narration" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
	vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: true } as ReturnType<typeof loadDeviceSettings>)
	const tool = speechTools.find((item) => item.name === "generate_speech")!
	const result = await tool.execute(
		{ text: "A quiet afternoon", mode: "custom", voice: "Sohee", instructions: "Speak softly." },
		{ mediaGenerationOnly: true },
	)
	expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "narration" }] })
	expect(playAudioStream).not.toHaveBeenCalled()
})
