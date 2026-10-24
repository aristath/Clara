import { beforeEach, describe, expect, it, vi } from "vitest"
import { SPEECH_RECIPE_MIME, type SpeechPlayback } from "@clara/shared/speech"
import { getAsset, getAssetPath } from "../chat/assets"
import { readFile, stat } from "node:fs/promises"
import { speechAudio } from "./tts"
import { playAudioStream } from "./audio-output"
import { playSpeech, readSpeech, readChatSpeech } from "./speech-replay"
import { requireUnlockedChatSession } from "../chat/sessions"
import { chatStore } from "../chat/file-store"
import { SessionLockedError } from "../chat/privacy"
vi.mock("../chat/assets", () => ({ getAsset: vi.fn(), getAssetPath: vi.fn() }))
vi.mock("node:fs/promises", () => ({ readFile: vi.fn(), stat: vi.fn() }))
vi.mock("./tts", () => ({ speechAudio: vi.fn() }))
vi.mock("./audio-output", () => ({ playAudioStream: vi.fn() }))
vi.mock("../chat/sessions", () => ({ requireUnlockedChatSession: vi.fn() }))
vi.mock("../chat/file-store", () => ({ chatStore: vi.fn() }))
const speech: SpeechPlayback = {
	text: "Hi",
	mode: "custom",
	language: "English",
	voice: "Vivian",
	instructions: "Warmly.",
}
beforeEach(() => {
	vi.resetAllMocks()
	vi.mocked(getAsset).mockReturnValue({ mimeType: SPEECH_RECIPE_MIME } as ReturnType<typeof getAsset>)
	vi.mocked(getAssetPath).mockReturnValue("/owned/speech.json")
	vi.mocked(stat).mockResolvedValue({ size: 100 } as Awaited<ReturnType<typeof stat>>)
	vi.mocked(readFile).mockResolvedValue(JSON.stringify(speech))
})
describe("speech replay", () => {
	it("resolves message text and delivery choices without any media dependency", () => {
		vi.mocked(requireUnlockedChatSession).mockReturnValue({ id: "chat" } as ReturnType<
			typeof requireUnlockedChatSession
		>)
		const { text, ...settings } = speech
		vi.mocked(chatStore).mockReturnValue({
			messages: () => [
				{ content: { parts: [{ type: "audio", assetId: "speech", transcript: text, speech: settings }] } },
			],
		} as unknown as ReturnType<typeof chatStore>)
		expect(readChatSpeech("chat", "speech")).toEqual(speech)
		expect(getAsset).not.toHaveBeenCalled()
		expect(() => readChatSpeech("chat", "other")).toThrow("not found")
		vi.mocked(requireUnlockedChatSession).mockReturnValue(null)
		expect(() => readChatSpeech("other-user-chat", "speech")).toThrow("Chat not found")
		vi.mocked(requireUnlockedChatSession).mockImplementation(() => {
			throw new SessionLockedError()
		})
		expect(() => readChatSpeech("locked", "speech")).toThrow("locked")
	})
	it("requires accessible owned data for standalone narration", async () => {
		expect(await readSpeech("owned")).toEqual(speech)
		vi.mocked(getAsset).mockReturnValue(null)
		await expect(readSpeech("other-user")).rejects.toThrow("not found")
	})
	it("keeps instructions and voice but uses fresh sampling on every replay", async () => {
		vi.mocked(speechAudio).mockImplementation(async function* () {
			yield await Promise.resolve(Buffer.from([1, 0]))
			return { finish_reason: "stop" }
		})
		const controller = new AbortController()
		vi.mocked(playAudioStream).mockImplementation(async (factory) => {
			if (typeof factory !== "function") throw new Error("Expected cancellation-aware source")
			for await (const _chunk of factory(controller.signal)) {
				/* consume PCM */
			}
		})
		await playSpeech(speech)
		await playSpeech(speech)
		for (const [input, signal] of vi.mocked(speechAudio).mock.calls) {
			expect(input).toEqual({
				input: "Hi",
				mode: "custom",
				language: "English",
				voice: "Vivian",
				instructions: "Warmly.",
			})
			expect(input).not.toHaveProperty("seed")
			expect(signal).toBe(controller.signal)
		}
	})
})
