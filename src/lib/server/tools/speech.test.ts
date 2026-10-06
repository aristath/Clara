import { afterEach, describe, expect, it, vi } from "vitest"
import { speechTools } from "./speech"
import { generateSpeech, speechVoices } from "../integrations/tts"
import { saveAssetBuffer } from "../chat/assets"
import { readFile, stat } from "node:fs/promises"
import { playAudioAsset } from "../integrations/audio-output"
import { loadDeviceSettings } from "../core/settings"

vi.mock("../integrations/tts", () => ({ generateSpeech: vi.fn(), speechVoices: vi.fn() }))
vi.mock("../chat/assets", () => ({ saveAssetBuffer: vi.fn() }))
vi.mock("node:fs/promises", () => ({ stat: vi.fn(), readFile: vi.fn() }))
vi.mock("../integrations/audio-output", () => ({ playAudioAsset: vi.fn() }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn(() => ({})) }))
const speech = speechTools.find((tool) => tool.name === "generate_speech")!
afterEach(() => vi.resetAllMocks())

describe("speech tools", () => {
	it("stores generated audio and carries its transcript to chat attachment delivery", async () => {
		const bytes = Buffer.from("wav")
		vi.mocked(generateSpeech).mockResolvedValue(bytes)
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "audio-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		const signal = new AbortController().signal
		const result = await speech.execute({ text: "Hello from Clara." }, { signal })
		expect(generateSpeech).toHaveBeenCalledWith(
			{ input: "Hello from Clara.", mode: "custom", language: "Auto", instructions: undefined },
			signal,
		)
		expect(saveAssetBuffer).toHaveBeenCalledWith(bytes, {
			filename: "clara-speech.wav",
			mimeType: "audio/wav",
			source: "tool",
		})
		expect(result).toMatchObject({
			ok: true,
			attachments: [{ assetId: "audio-1", transcript: "Hello from Clara." }],
		})
		expect(playAudioAsset).toHaveBeenCalledWith("audio-1", signal)
	})
	it("retains the attachment when playback fails and does not regenerate", async () => {
		vi.mocked(generateSpeech).mockResolvedValue(Buffer.from("wav"))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		vi.mocked(playAudioAsset).mockRejectedValue(new Error("Output disconnected"))
		const result = await speech.execute({ text: "Hello" })
		expect(result).toMatchObject({ ok: true, attachments: [{ assetId: "saved", transcript: "Hello" }] })
		expect((result as { text: string }).text).toContain("Output disconnected")
		expect(generateSpeech).toHaveBeenCalledTimes(1)
	})
	it("does not play when automatic playback is disabled", async () => {
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioAutoPlay: false } as ReturnType<typeof loadDeviceSettings>)
		vi.mocked(generateSpeech).mockResolvedValue(Buffer.from("wav"))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "saved" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({ text: "Hello" })
		expect(playAudioAsset).not.toHaveBeenCalled()
	})
	it("lists the installed backend voices", async () => {
		vi.mocked(speechVoices).mockResolvedValue({ voices: ["Serena"] })
		expect(await speechTools[0].execute({})).toBe('{"voices":["Serena"]}')
	})
	it.each([
		{ text: "" },
		{ text: "a".repeat(2001) },
		{ text: "hi", mode: "unknown" },
		{ text: "hi", mode: "design" },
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
		vi.mocked(generateSpeech).mockResolvedValue(Buffer.from("wav"))
		vi.mocked(saveAssetBuffer).mockResolvedValue({ id: "clone-1" } as Awaited<ReturnType<typeof saveAssetBuffer>>)
		await speech.execute({ text: "Hello", mode: "clone", reference_path: "/ref.wav", reference_text: "Reference" })
		expect(generateSpeech).toHaveBeenCalledWith(
			expect.objectContaining({ mode: "clone", reference_audio: "cmVm", reference_text: "Reference" }),
			undefined,
		)
	})
	it("does not synthesize after cancellation or retry after a storage failure", async () => {
		await expect(speech.execute({ text: "hi" }, { signal: AbortSignal.abort() })).rejects.toThrow()
		expect(generateSpeech).not.toHaveBeenCalled()
		vi.mocked(generateSpeech).mockResolvedValue(Buffer.from("wav"))
		vi.mocked(saveAssetBuffer).mockRejectedValue(new Error("Disk full"))
		await expect(speech.execute({ text: "hi" })).rejects.toThrow("Do not generate a duplicate")
		expect(generateSpeech).toHaveBeenCalledTimes(1)
	})
})
