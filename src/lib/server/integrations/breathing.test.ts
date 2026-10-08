import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { currentBreathingStatus, endBreathing, setBreathing } from "./breathing"

const mocks = vi.hoisted(() => ({ get: vi.fn(), start: vi.fn(), stop: vi.fn(), check: vi.fn(), user: "user-1" }))
vi.mock("../core/users", () => ({
	currentUserId: () => mocks.user,
	runWithUserContext: (_user: string, fn: () => unknown) => fn(),
}))
vi.mock("../core/settings", () => ({ loadSettings: vi.fn() }))
vi.mock("./breathing-presets", () => ({ getBreathingPreset: mocks.get }))
vi.mock("./breathing-output", () => ({
	applyBreathingVolume: vi.fn(),
	breathingSelection: () => null,
	canConfigureBreathing: () => true,
	shutdownBreathingOutput: vi.fn(),
	assertBreathingOutputAvailable: mocks.check,
	breathingStatus: () => ({ playing: false }),
	startBreathing: mocks.start,
	stopBreathing: mocks.stop,
}))
const result = { preset: { filename: "slow-breathing.wav" }, path: "/owned/slow-breathing.wav", cached: false }
beforeEach(() => {
	mocks.user = "user-1"
	mocks.get.mockResolvedValue(result)
	mocks.start.mockResolvedValue(undefined)
	mocks.stop.mockResolvedValue(undefined)
})
afterEach(async () => {
	await endBreathing()
	vi.clearAllMocks()
})

it("retains a completed preset when playback fails so the same description can be retried", async () => {
	mocks.start.mockRejectedValueOnce(new Error("speaker unavailable"))
	expect(await setBreathing("slow breathing", 3, 0.25)).toMatchObject({
		...result,
		playing: false,
		playbackError: "speaker unavailable",
	})
	mocks.get.mockResolvedValueOnce({ ...result, cached: true })
	expect(await setBreathing("slow breathing", 3, 0.25)).toMatchObject({ cached: true, playing: true })
})

it("stop cancels the current user's pending generation and prevents delayed playback", async () => {
	mocks.get.mockImplementationOnce(
		(_description, _cycles, signal: AbortSignal) =>
			new Promise((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(new Error("worker cancelled")), { once: true })
			}),
	)
	const generation = setBreathing("slow breathing", 3, 0.25)
	const rejected = expect(generation).rejects.toThrow(/cancelled/)
	expect(currentBreathingStatus()).toMatchObject({ generating: true })
	await endBreathing()
	await rejected
	expect(mocks.start).not.toHaveBeenCalled()
	expect(mocks.stop).toHaveBeenCalledOnce()
	expect(currentBreathingStatus()).toMatchObject({ generating: false })
})

it("another user cannot cancel a generation and concurrent starts are rejected", async () => {
	let finish!: (value: typeof result) => void
	mocks.get.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve
			}),
	)
	const generation = setBreathing("slow breathing", 3, 0.25)
	mocks.user = "other"
	expect(currentBreathingStatus()).toMatchObject({ generating: false })
	await endBreathing()
	await expect(setBreathing("heavy breathing", 3, 0.25)).rejects.toThrow(/pending/)
	mocks.user = "user-1"
	finish(result)
	await generation
	expect(mocks.start).toHaveBeenCalledOnce()
})

it("validates volume and cancellation before generating", async () => {
	await expect(setBreathing("slow breathing", 3, 2)).rejects.toThrow(/volume/)
	await expect(setBreathing("slow breathing", 3, 0.25, AbortSignal.abort())).rejects.toThrow()
	expect(mocks.get).not.toHaveBeenCalled()
})
