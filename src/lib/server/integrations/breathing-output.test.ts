import { beforeEach, expect, it, vi } from "vitest"
import { audioCall, audioRequest } from "../audio/engine"
import { notifySpeechPlayback } from "./audio-playback-events"
import {
	startBreathing,
	stopBreathing,
	applyBreathingVolume,
	breathingStatus,
	breathingSelection,
	canConfigureBreathing,
	assertBreathingOutputAvailable,
	shutdownBreathingOutput,
} from "./breathing-output"
vi.mock("../audio/engine", () => ({ audioCall: vi.fn(), audioRequest: vi.fn() }))
vi.mock("../core/settings", () => ({
	loadDeviceSettings: () => ({ audioOutputDevices: ["selected"], breathingVolume: 0.25 }),
}))
beforeEach(() => vi.resetAllMocks())
it("passes the selected preset, saved routing and gain to the native owner", async () => {
	const preset = { filename: "sfx:relaxed", description: "Relaxed" }
	const signal = new AbortController().signal
	await startBreathing(preset, "/owned/loop.json", 0.5, signal, true, true, 300)
	expect(audioRequest).toHaveBeenCalledWith(
		"breathing-start",
		{
			preset,
			path: "/owned/loop.json",
			volume: 0.5,
			isDefault: true,
			sequence: true,
			fadeMs: 300,
			devices: ["selected"],
			baseVolume: 0.25,
		},
		signal,
	)
})
it("uses native ownership for status, selection, configuration and controls", async () => {
	breathingStatus()
	breathingSelection()
	canConfigureBreathing()
	assertBreathingOutputAvailable()
	applyBreathingVolume(0.6)
	for (const op of ["breathing-status", "breathing-selection", "breathing-can-configure", "breathing-available"])
		expect(audioCall).toHaveBeenCalledWith(op)
	expect(audioCall).toHaveBeenCalledWith("breathing-volume", { volume: 0.6 })
	await stopBreathing(300)
	expect(audioRequest).toHaveBeenCalledWith("breathing-stop", { fadeMs: 300 })
	await shutdownBreathingOutput()
	expect(audioRequest).toHaveBeenCalledWith("breathing-shutdown")
})
it("waits for the native pause before allowing foreground application callbacks to settle", async () => {
	let finish!: () => void
	vi.mocked(audioRequest).mockReturnValue(
		new Promise((resolve) => {
			finish = () => resolve(null)
		}),
	)
	let settled = false
	const pending = notifySpeechPlayback(true).then(() => {
		settled = true
	})
	await Promise.resolve()
	expect(settled).toBe(false)
	finish()
	await pending
	expect(audioRequest).toHaveBeenCalledWith("breathing-pause")
})
