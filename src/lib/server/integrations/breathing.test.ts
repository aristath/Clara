import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { SoundCatalog } from "@clara/shared"
const mocks = vi.hoisted(() => ({
	user: "user-1",
	foreground: false,
	selection: null as { preset: { filename: string }; isDefault: boolean; device: string; selection: string[] } | null,
	settings: { defaultBreathingPreset: "sfx:default", breathingVolume: 0.25, audioOutputDevices: [] as string[] },
	start: vi.fn(),
	stop: vi.fn(),
	prepare: vi.fn(),
	saved: vi.fn(),
	listener: undefined as ((playing: boolean) => Promise<void>) | undefined,
}))
vi.mock("../core/users", () => ({
	currentUserId: () => mocks.user,
	runWithUserContext: async (user: string, work: () => unknown) => {
		const previous = mocks.user
		mocks.user = user
		try {
			return await work()
		} finally {
			mocks.user = previous
		}
	},
}))
vi.mock("../core/settings", () => ({ loadSettings: () => mocks.settings }))
vi.mock("./audio-output", () => ({ isAudioPlaybackActive: () => mocks.foreground }))
vi.mock("./audio-playback-events", () => ({
	onSpeechPlaybackChange: (listener: typeof mocks.listener) => {
		mocks.listener = listener
	},
}))
vi.mock("./sound-breathing", () => ({ prepareSoundLoop: mocks.prepare, getDefaultBreathingPreset: mocks.saved }))
vi.mock("./breathing-output", () => ({
	assertBreathingOutputAvailable: vi.fn(),
	canConfigureBreathing: () => true,
	breathingStatus: () => ({ playing: !!mocks.selection }),
	breathingSelection: () => mocks.selection,
	applyBreathingVolume: vi.fn(),
	shutdownBreathingOutput: vi.fn(),
	startBreathing: mocks.start,
	stopBreathing: mocks.stop,
}))
let breathing: typeof import("./breathing")
beforeEach(async () => {
	vi.useFakeTimers()
	vi.resetModules()
	vi.clearAllMocks()
	mocks.user = "user-1"
	mocks.foreground = false
	mocks.selection = null
	mocks.settings = { defaultBreathingPreset: "sfx:default", breathingVolume: 0.25, audioOutputDevices: [] }
	mocks.saved.mockResolvedValue({ preset: { filename: "sfx:default" }, path: "/default.loop.json", sequence: true })
	mocks.prepare.mockImplementation((name: string) => ({
		preset: { filename: `sfx:${name}` },
		path: `/${name}.loop.json`,
		sequence: true,
	}))
	mocks.start.mockImplementation(
		(preset: { filename: string }, _path: string, _gain: number, _signal: unknown, isDefault: boolean) => {
			mocks.selection = { preset, isDefault, device: "jabra", selection: [...mocks.settings.audioOutputDevices] }
		},
	)
	mocks.stop.mockImplementation(() => {
		mocks.selection = null
	})
	breathing = await import("./breathing")
})
afterEach(async () => {
	await breathing.shutdownBreathing()
	vi.useRealTimers()
})
const catalog = { recordings: [], presets: [] } as unknown as SoundCatalog
it("starts a saved default without inference and avoids repeated startups", async () => {
	await breathing.configureDefaultBreathing()
	await breathing.configureDefaultBreathing()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledWith(
		{ filename: "sfx:default" },
		"/default.loop.json",
		1,
		undefined,
		true,
		true,
		0,
	)
})
it("keeps a temporary loop until foreground playback, then restores the saved default", async () => {
	await breathing.startSoundLoop("nervous", catalog)
	await breathing.configureDefaultBreathing()
	expect(mocks.start).toHaveBeenCalledOnce()
	mocks.foreground = true
	await mocks.listener!(true)
	expect(mocks.stop).toHaveBeenCalledOnce()
	expect(mocks.selection).toBeNull()
	mocks.foreground = false
	await mocks.listener!(false)
	expect(mocks.selection?.preset.filename).toBe("sfx:default")
	expect(mocks.selection?.isDefault).toBe(true)
})
it("replaces a loop once, stops explicitly back to default, and cancels its old expiry", async () => {
	await breathing.startSoundLoop("first", catalog)
	await breathing.startSoundLoop("second", catalog)
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: "second" })
	await breathing.restoreDefaultBreathing()
	expect(mocks.selection?.preset.filename).toBe("sfx:default")
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: null })
})
it("refuses a loop while foreground audio is active and honors cancellation", async () => {
	mocks.foreground = true
	await expect(breathing.startSoundLoop("nervous", catalog)).rejects.toThrow("foreground")
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.foreground = false
	const controller = new AbortController()
	controller.abort()
	await expect(breathing.startSoundLoop("nervous", catalog, controller.signal)).rejects.toThrow()
})
it("waits for startup during shutdown and reports an unavailable default", async () => {
	mocks.saved.mockRejectedValueOnce(new Error("missing loop"))
	await expect(breathing.configureDefaultBreathing()).rejects.toThrow("missing")
	expect(breathing.currentBreathingStatus()).toMatchObject({ defaultError: "missing loop" })
	await breathing.shutdownBreathing()
	await expect(breathing.startSoundLoop("nervous", catalog)).rejects.toThrow("shutting down")
})

it("defers a newly selected default until foreground playback finishes", async () => {
	mocks.foreground = true
	await breathing.configureDefaultBreathing()
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.foreground = false
	await mocks.listener!(false)
	expect(mocks.selection?.preset.filename).toBe("sfx:default")
})

it("expires a temporary loop after 30s with a fade, while the default keeps running", async () => {
	await breathing.startSoundLoop("fast", catalog)
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: "fast", expiresAt: Date.now() + 30_000 })
	await vi.advanceTimersByTimeAsync(29_999)
	expect(mocks.stop).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1)
	expect(mocks.stop).toHaveBeenCalledWith(300)
	expect(mocks.start).toHaveBeenLastCalledWith(expect.anything(), "/default.loop.json", 1, undefined, true, true, 300)
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: null, expiresAt: null })
	await vi.advanceTimersByTimeAsync(120_000)
	expect(mocks.start).toHaveBeenCalledTimes(2)
})
it("starts the expiry clock after preparation and playback startup", async () => {
	let ready!: () => void
	mocks.prepare.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				ready = () => resolve({ preset: { filename: "fast" }, path: "/fast" })
			}),
	)
	const started = breathing.startSoundLoop("fast", catalog, undefined, false, 20_000)
	await vi.advanceTimersByTimeAsync(29_000)
	ready()
	await started
	await vi.advanceTimersByTimeAsync(19_999)
	expect(mocks.stop).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(1)
	expect(mocks.selection?.isDefault).toBe(true)
})
it("replaces the old deadline rather than letting it stop the new breathing state", async () => {
	await breathing.startSoundLoop("first", catalog, undefined, false, 20_000)
	await vi.advanceTimersByTimeAsync(10_000)
	await breathing.startSoundLoop("second", catalog)
	await vi.advanceTimersByTimeAsync(10_000)
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: "second" })
	expect(mocks.stop).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(20_000)
	expect(mocks.selection?.isDefault).toBe(true)
	expect(mocks.stop).toHaveBeenCalledOnce()
})
it("clears expiry on foreground playback, explicit stop and shutdown", async () => {
	await breathing.startSoundLoop("first", catalog)
	mocks.foreground = true
	await mocks.listener!(true)
	mocks.foreground = false
	await mocks.listener!(false)
	await vi.advanceTimersByTimeAsync(31_000)
	expect(mocks.stop).toHaveBeenCalledTimes(1)
	await breathing.startSoundLoop("second", catalog)
	await breathing.restoreDefaultBreathing()
	await vi.advanceTimersByTimeAsync(31_000)
	expect(mocks.stop).toHaveBeenCalledTimes(2)
	await breathing.startSoundLoop("third", catalog)
	await breathing.shutdownBreathing()
	await vi.advanceTimersByTimeAsync(31_000)
	expect(mocks.stop).toHaveBeenCalledTimes(2)
})

it("a replay stop cannot cancel a different automatic or replacement breathing loop", async () => {
	await breathing.startSoundLoop("first", catalog, undefined, false, 30_000, "manual-first")
	expect(breathing.currentBreathingStatus()).toMatchObject({ playbackId: "manual-first" })
	await breathing.startSoundLoop("second", catalog, undefined, false, 30_000, "automatic-second")
	await breathing.restoreDefaultBreathing("manual-first")
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: "second", playbackId: "automatic-second" })
	expect(mocks.stop).not.toHaveBeenCalled()
	await breathing.restoreDefaultBreathing("automatic-second")
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: null, playbackId: null })
	expect(mocks.selection?.isDefault).toBe(true)
})

it("holds the following response sound until the loop has expired and its fade has finished", async () => {
	await breathing.startSoundLoop("first", catalog, undefined, false, 8_000, "first", 42)
	let finished = false
	const waiting = breathing.waitForResponseSoundLoop(42).then(() => {
		finished = true
	})
	await vi.advanceTimersByTimeAsync(7_999)
	expect(finished).toBe(false)
	let finishStop!: () => void
	mocks.stop.mockImplementationOnce(
		() =>
			new Promise<void>((resolve) => {
				finishStop = resolve
			}),
	)
	await vi.advanceTimersByTimeAsync(1)
	expect(finished).toBe(false)
	finishStop()
	await waiting
	expect(finished).toBe(true)
})

it("keeps a response sound waiting through speech that interrupted its preceding loop", async () => {
	await breathing.startSoundLoop("first", catalog, undefined, false, 8_000, "first", 42)
	let finished = false
	const waiting = breathing.waitForResponseSoundLoop(42).then(() => {
		finished = true
	})
	mocks.foreground = true
	await mocks.listener!(true)
	expect(finished).toBe(false)
	mocks.foreground = false
	await mocks.listener!(false)
	await waiting
	expect(finished).toBe(true)
})

it("does not make another response or profile wait for an unrelated loop", async () => {
	await breathing.startSoundLoop("first", catalog, undefined, false, 8_000, "first", 42)
	await breathing.waitForResponseSoundLoop(43)
	await breathing.waitForResponseSoundLoop(undefined)
	mocks.user = "other"
	await breathing.waitForResponseSoundLoop(42)
	mocks.user = "user-1"
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: "first" })
})

it("cancels a queued sound without stopping the preceding loop or its replacement", async () => {
	await breathing.startSoundLoop("first", catalog, undefined, false, 8_000, "first", 42)
	const controller = new AbortController()
	const waiting = breathing.waitForResponseSoundLoop(42, controller.signal)
	const cancelled = expect(waiting).rejects.toThrow("Cancelled")
	controller.abort(new Error("Cancelled"))
	await cancelled
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: "first" })
	const completed = breathing.waitForResponseSoundLoop(42)
	await breathing.startSoundLoop("replacement", catalog, undefined, false, 8_000, "replacement", 43)
	await completed
	expect(breathing.currentBreathingStatus()).toMatchObject({ loop: "replacement" })
})

it("releases waiting response sounds on an explicit stop and shutdown", async () => {
	await breathing.startSoundLoop("first", catalog, undefined, false, 8_000, "first", 42)
	const first = breathing.waitForResponseSoundLoop(42)
	await breathing.restoreDefaultBreathing("first")
	await first
	await breathing.startSoundLoop("second", catalog, undefined, false, 8_000, "second", 42)
	const second = breathing.waitForResponseSoundLoop(42)
	await breathing.shutdownBreathing()
	await second
})

it("restarts the saved breathing loop once when the selected speakers change", async () => {
	await breathing.configureDefaultBreathing()
	mocks.settings.audioOutputDevices = ["jabra", "plantronics"]
	await breathing.configureDefaultBreathing()
	await breathing.configureDefaultBreathing()
	expect(mocks.start).toHaveBeenCalledTimes(2)
	expect(mocks.selection?.selection).toEqual(["jabra", "plantronics"])
})
