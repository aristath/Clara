import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ wait: vi.fn(), catalog: vi.fn(), play: vi.fn(), stop: vi.fn() }))
vi.mock("../integrations/breathing", () => ({ waitForResponseSoundLoop: mocks.wait }))
vi.mock("../integrations/sound-library", () => ({ availableSounds: mocks.catalog }))
vi.mock("../integrations/sound-renderer", () => ({ playSoundSequence: mocks.play, stopSoundPlayback: mocks.stop }))
import { callTestTool } from "./native-tool-test-support"

beforeEach(() => {
	vi.resetAllMocks()
	mocks.catalog.mockResolvedValue({ sounds: [], presets: [] })
})

it("describes native playback and loop completion without directing callers to an element", async () => {
	const result = await callTestTool("sound_catalog", {})
	expect(result).toMatchObject({ ok: true, data: { sounds: [], presets: [] } })
	expect(result && typeof result === "object" && result.text).toContain("play_sfx")
	expect(result && typeof result === "object" && result.text).not.toContain("<sfx")
})

it.each([false, true])("runs native playback with loop=%s and reports the appropriate completion", async (looping) => {
	const outcome = looping
		? { looping: true, name: "breathing", durationSeconds: 20 }
		: { durationSeconds: 2, steps: [] }
	mocks.play.mockResolvedValue(outcome)
	const signal = new AbortController().signal
	const result = await callTestTool("play_sfx", { sequence: "breathing", duration: "20s" }, { messageId: 42, signal })
	const nativeSignal = mocks.wait.mock.calls[0]?.[1] as AbortSignal
	expect(nativeSignal).toBeInstanceOf(AbortSignal)
	expect(nativeSignal.aborted).toBe(false)
	expect(mocks.wait).toHaveBeenCalledWith(42, nativeSignal)
	expect(mocks.play).toHaveBeenCalledWith("breathing", nativeSignal, { messageId: 42, duration: "20s" })
	expect(result).toMatchObject({ ok: true, data: outcome })
	expect(result && typeof result === "object" && result.text).toContain(
		looping ? "Looping breathing for 20s" : "performance finished",
	)
})
