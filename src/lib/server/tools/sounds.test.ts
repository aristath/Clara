import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ wait: vi.fn(), catalog: vi.fn(), play: vi.fn(), stop: vi.fn() }))
vi.mock("../integrations/breathing", () => ({ waitForResponseSoundLoop: mocks.wait }))
vi.mock("../integrations/sound-library", () => ({ availableSounds: mocks.catalog }))
vi.mock("../integrations/sound-renderer", () => ({ playSoundSequence: mocks.play, stopSoundPlayback: mocks.stop }))
import { soundTools } from "./sounds"

beforeEach(() => {
	vi.resetAllMocks()
	mocks.catalog.mockResolvedValue({ sounds: [], presets: [] })
})

it("describes native playback and loop completion without directing callers to an element", async () => {
	const result = await soundTools.find((tool) => tool.name === "sound_catalog")!.execute({})
	expect(result).toMatchObject({ ok: true, data: { sounds: [], presets: [] } })
	expect(typeof result === "object" && result.text).toContain("play_sfx")
	expect(typeof result === "object" && result.text).not.toContain("<sfx")
})

it.each([false, true])("runs native playback with loop=%s and reports the appropriate completion", async (looping) => {
	const outcome = looping
		? { looping: true, name: "breathing", durationSeconds: 20 }
		: { durationSeconds: 2, steps: [] }
	mocks.play.mockResolvedValue(outcome)
	const signal = new AbortController().signal
	const result = await soundTools
		.find((tool) => tool.name === "play_sfx")!
		.execute({ sequence: "breathing", duration: "20s" }, { messageId: 42, signal })
	expect(mocks.wait).toHaveBeenCalledWith(42, signal)
	expect(mocks.play).toHaveBeenCalledWith("breathing", signal, { messageId: 42, duration: "20s" })
	expect(result).toMatchObject({ ok: true, data: outcome })
	expect(typeof result === "object" && result.text).toContain(
		looping ? "Looping breathing for 20s" : "performance finished",
	)
})
