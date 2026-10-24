import { beforeEach, describe, expect, it, vi } from "vitest"
import { SPEECH_RECIPE_MIME } from "@clara/shared/speech"
import { getAsset, getAssetPath } from "../chat/assets"
import { readFile, stat } from "node:fs/promises"
import { prepareSpeech, speechAudio, type SpeechRecipe } from "./tts"
import { playAudioStream } from "./audio-output"
import { playSpeechRecipe, readSpeechRecipe, verifySpeechRecipe } from "./speech-replay"

vi.mock("../chat/assets", () => ({ getAsset: vi.fn(), getAssetPath: vi.fn() }))
vi.mock("node:fs/promises", () => ({ readFile: vi.fn(), stat: vi.fn() }))
vi.mock("./tts", () => ({ prepareSpeech: vi.fn(), speechAudio: vi.fn() }))
vi.mock("./audio-output", () => ({ playAudioStream: vi.fn() }))
const recipe: SpeechRecipe = {
	format: "clara-speech-v1",
	input: { input: "Hi", seed: 7, language: "English", mode: "custom" },
	identity: { model: "Qwen", revision: "pinned" },
}
beforeEach(() => {
	vi.resetAllMocks()
	vi.mocked(prepareSpeech).mockResolvedValue(recipe)
	vi.mocked(getAsset).mockReturnValue({ mimeType: SPEECH_RECIPE_MIME } as ReturnType<typeof getAsset>)
	vi.mocked(getAssetPath).mockReturnValue("/owned/recipe.json")
	vi.mocked(stat).mockResolvedValue({ size: 100 } as Awaited<ReturnType<typeof stat>>)
	vi.mocked(readFile).mockResolvedValue(JSON.stringify(recipe))
})
describe("speech replay", () => {
	it("requires an accessible owned asset and a complete durable recipe", async () => {
		expect(await readSpeechRecipe("owned")).toEqual(recipe)
		vi.mocked(getAsset).mockReturnValue(null)
		await expect(readSpeechRecipe("other-user")).rejects.toThrow("not found")
		expect(readFile).toHaveBeenCalledTimes(1)
	})
	it("rejects changed model revisions before submitting generation", async () => {
		vi.mocked(prepareSpeech).mockResolvedValue({ ...recipe, identity: { ...recipe.identity, revision: "changed" } })
		await expect(playSpeechRecipe(recipe)).rejects.toThrow("changed")
		expect(speechAudio).not.toHaveBeenCalled()
		expect(playAudioStream).not.toHaveBeenCalled()
	})
	it("compares identity fields independently of JSON key order", async () => {
		await expect(
			verifySpeechRecipe({ ...recipe, identity: { revision: "pinned", model: "Qwen" } }),
		).resolves.toBeUndefined()
	})
	it("replays the stored seed/settings and propagates completion and playback cancellation", async () => {
		vi.mocked(speechAudio).mockImplementation(async function* () {
			yield await Promise.resolve(Buffer.from([1, 0]))
			return { finish_reason: "stop" }
		})
		const controller = new AbortController()
		const received: number[] = []
		vi.mocked(playAudioStream).mockImplementation(async (factory) => {
			if (typeof factory !== "function") throw new Error("Expected cancellation-aware stream")
			for await (const chunk of factory(controller.signal)) received.push(...chunk)
		})
		expect(await playSpeechRecipe(recipe)).toEqual({ finish_reason: "stop" })
		expect(received).toEqual([1, 0])
		expect(speechAudio).toHaveBeenCalledWith(recipe.input, controller.signal)
	})
})
