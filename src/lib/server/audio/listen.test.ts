import { expect, it, vi } from "vitest"
import { captureAudio } from "./capture"
import { listenToSpeech } from "./listen"
vi.mock("./capture", () => ({ captureAudio: vi.fn() }))
it("uses concurrent native capture/recognition and returns its preserved recording", async () => {
	const value = { asset: { id: "saved" }, transcript: null, error: "ASR busy" } as Awaited<
		ReturnType<typeof captureAudio>
	>
	vi.mocked(captureAudio).mockResolvedValue(value)
	const signal = new AbortController().signal
	expect(await listenToSpeech(5, "selected", { language: "Greek" }, signal)).toBe(value)
	expect(captureAudio).toHaveBeenCalledWith(5, "selected", signal, { language: "Greek" })
})
