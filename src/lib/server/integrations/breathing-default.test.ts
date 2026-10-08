import { beforeEach, expect, it, vi } from "vitest"
import type { BreathingPreset } from "./breathing-presets"

const mocks = vi.hoisted(() => ({
	user: "user-1",
	settings: { defaultBreathingPreset: "slow.wav", audioOutputDevice: "jabra", breathingVolume: 0.2 },
	selection: null as { preset: BreathingPreset; device: string; volume: number; isDefault: boolean } | null,
	available: true,
	get: vi.fn(),
	saved: vi.fn(),
	start: vi.fn<
		(
			preset: BreathingPreset,
			path: string,
			volume: number,
			signal?: AbortSignal,
			isDefault?: boolean,
		) => Promise<void>
	>(),
	stop: vi.fn(),
	volume: vi.fn(),
	shutdown: vi.fn(),
}))
vi.mock("../core/users", () => ({
	currentUserId: () => mocks.user,
	runWithUserContext: (_id: string, fn: () => unknown) => fn(),
}))
vi.mock("../core/settings", () => ({ loadSettings: () => Promise.resolve(mocks.settings) }))
vi.mock("./breathing-presets", () => ({ getBreathingPreset: mocks.get, getSavedBreathingPreset: mocks.saved }))
vi.mock("./breathing-output", () => ({
	assertBreathingOutputAvailable: vi.fn(),
	canConfigureBreathing: () => mocks.available,
	breathingSelection: () => mocks.selection,
	breathingStatus: () => ({ playing: mocks.selection !== null }),
	startBreathing: mocks.start,
	stopBreathing: mocks.stop,
	applyBreathingVolume: mocks.volume,
	shutdownBreathingOutput: mocks.shutdown,
}))
let breathing: typeof import("./breathing")
const preset = { filename: "slow.wav" } as BreathingPreset
beforeEach(async () => {
	vi.resetModules()
	vi.clearAllMocks()
	mocks.user = "user-1"
	mocks.settings = { defaultBreathingPreset: "slow.wav", audioOutputDevice: "jabra", breathingVolume: 0.2 }
	mocks.selection = null
	mocks.available = true
	mocks.saved.mockResolvedValue({ preset, path: "/owned/slow.wav" })
	mocks.start.mockImplementation((selected, _path, volume, _signal, isDefault = false) => {
		mocks.selection = { preset: selected, device: "jabra", volume, isDefault }
		return Promise.resolve()
	})
	mocks.stop.mockImplementation(() => {
		mocks.selection = null
	})
	breathing = await import("./breathing")
})

it("starts the saved idle preset at the configured volume, without inference or repeated restarts", async () => {
	await breathing.configureDefaultBreathing()
	await breathing.configureDefaultBreathing()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledWith(preset, "/owned/slow.wav", 1, expect.any(AbortSignal), true)
	expect(mocks.get).not.toHaveBeenCalled()
})

it("changes an active default and turns it off without replacing a tool's explicit choice", async () => {
	await breathing.configureDefaultBreathing()
	mocks.settings.defaultBreathingPreset = "deep.wav"
	mocks.saved.mockResolvedValue({ preset: { filename: "deep.wav" }, path: "/owned/deep.wav" })
	await breathing.configureDefaultBreathing(true)
	expect(mocks.start).toHaveBeenCalledTimes(2)
	mocks.settings.defaultBreathingPreset = ""
	await breathing.configureDefaultBreathing(true)
	expect(mocks.stop).toHaveBeenCalledOnce()
	mocks.selection = { preset, device: "jabra", volume: 0.5, isDefault: false }
	mocks.settings.defaultBreathingPreset = "deep.wav"
	await breathing.configureDefaultBreathing()
	expect(mocks.start).toHaveBeenCalledTimes(2)
	expect(mocks.stop).toHaveBeenCalledOnce()
})

it("honors an intentional stop until a default selection is applied again", async () => {
	await breathing.configureDefaultBreathing()
	await breathing.endBreathing()
	await breathing.configureDefaultBreathing()
	expect(mocks.start).toHaveBeenCalledOnce()
	await breathing.configureDefaultBreathing(true)
	expect(mocks.start).toHaveBeenCalledTimes(2)
})

it("refuses to take over another user's output and reports missing audio without generating it", async () => {
	mocks.available = false
	await breathing.configureDefaultBreathing()
	expect(mocks.saved).not.toHaveBeenCalled()
	mocks.available = true
	mocks.saved.mockRejectedValueOnce(new Error("preset missing"))
	await expect(breathing.configureDefaultBreathing()).rejects.toThrow(/missing/)
	expect(breathing.currentBreathingStatus()).toMatchObject({ defaultError: "preset missing" })
	expect(mocks.get).not.toHaveBeenCalled()
})

it("cancels a pending default startup and does not resume it during shutdown", async () => {
	mocks.start.mockImplementationOnce(
		(_preset, _path, _volume, signal) =>
			new Promise((_resolve, reject) => {
				signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true })
			}),
	)
	const configuring = breathing.configureDefaultBreathing()
	const rejected = expect(configuring).rejects.toThrow(/cancelled/)
	await vi.waitFor(() => expect(mocks.start).toHaveBeenCalledOnce())
	await breathing.shutdownBreathing()
	await rejected
	expect(mocks.shutdown).toHaveBeenCalledOnce()
	await breathing.configureDefaultBreathing()
	expect(mocks.start).toHaveBeenCalledOnce()
})
