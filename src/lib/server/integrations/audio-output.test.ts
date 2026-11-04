import { beforeEach, expect, it, vi } from "vitest"
import { stat } from "node:fs/promises"
import { getAsset } from "../chat/assets"
import { loadDeviceSettings } from "../core/settings"
import { audioCall, audioRequest } from "../audio/engine"
import { onSpeechPlaybackChange } from "./audio-playback-events"
import {
	audioOutputs,
	playAudioFile,
	playAudioAsset,
	playSpeechAudio,
	stopAudioPlayback,
	shutdownAudioPlayback,
	applySpeechVolume,
	testAudioOutput,
} from "./audio-output"

vi.mock("../audio/engine", () => ({ audioCall: vi.fn(), audioRequest: vi.fn() }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn() }))
vi.mock("../chat/assets", () => ({ getAsset: vi.fn(), getAssetPath: () => "/owned/clip.wav" }))
vi.mock("node:fs/promises", () => ({ stat: vi.fn() }))
beforeEach(() => {
	vi.resetAllMocks()
	vi.mocked(loadDeviceSettings).mockReturnValue({ audioOutputDevices: ["selected"], speechVolume: 0.4 } as ReturnType<
		typeof loadDeviceSettings
	>)
	vi.mocked(getAsset).mockReturnValue({ mimeType: "audio/wav" } as ReturnType<typeof getAsset>)
	vi.mocked(stat).mockResolvedValue({ size: 1000 } as Awaited<ReturnType<typeof stat>>)
	vi.mocked(audioRequest).mockResolvedValue({ metadata: { device: "cpu", sample_rate: 24000 } })
})
it("reserves before callbacks and retains routing through application completion", async () => {
	const order: string[] = []
	vi.mocked(audioCall).mockImplementation((op) => {
		order.push(op)
	})
	vi.mocked(audioRequest).mockImplementation((op) => {
		order.push(op)
		return Promise.resolve({ metadata: {} })
	})
	const off = onSpeechPlaybackChange((playing) => {
		order.push(String(playing))
	})
	try {
		await playAudioAsset("owned")
		expect(order).toEqual(["reserve-playback", "true", "play-file", "false", "release-playback"])
		expect(audioRequest).toHaveBeenCalledWith(
			"play-file",
			expect.objectContaining({ path: "/owned/clip.wav", devices: ["selected"], volume: 0.4 }),
			undefined,
		)
	} finally {
		off()
	}
})
it("preserves native failure and completes callbacks without replaying playback", async () => {
	const nativeError = new Error("Selected speaker disconnected")
	vi.mocked(audioRequest).mockImplementation((op) =>
		op === "play-file" ? Promise.reject(nativeError) : Promise.resolve(null),
	)
	const listener = vi.fn()
	const off = onSpeechPlaybackChange(listener)
	try {
		await expect(playAudioFile("/owned/clip.wav")).rejects.toBe(nativeError)
		expect(listener.mock.calls).toEqual([[true], [false]])
		expect(vi.mocked(audioRequest).mock.calls.filter(([op]) => op === "play-file")).toHaveLength(1)
	} finally {
		off()
	}
})
it("keeps speech generation in the native player and returns its receipt", async () => {
	const signal = new AbortController().signal
	const input = { input: "Hello", mode: "custom" as const, language: "English", voice: "Vivian" }
	expect(await playSpeechAudio(input, signal)).toEqual({ device: "cpu", sample_rate: 24000 })
	expect(audioRequest).toHaveBeenCalledWith("play-speech", expect.objectContaining({ input }), signal)
})
it("rejects inaccessible, non-audio and oversized assets before reserving playback", async () => {
	vi.mocked(getAsset).mockReturnValue(null)
	await expect(playAudioAsset("foreign")).rejects.toThrow("not found")
	vi.mocked(getAsset).mockReturnValue({ mimeType: "image/png" } as ReturnType<typeof getAsset>)
	await expect(playAudioAsset("image")).rejects.toThrow("not audio")
	vi.mocked(getAsset).mockReturnValue({ mimeType: "audio/wav" } as ReturnType<typeof getAsset>)
	vi.mocked(stat).mockResolvedValue({ size: 11 * 1024 * 1024 } as Awaited<ReturnType<typeof stat>>)
	await expect(playAudioAsset("large")).rejects.toThrow("10 MiB")
	expect(audioCall).not.toHaveBeenCalled()
})
it("passes selections, draft output tests and saved gain directly to the native owner", async () => {
	await audioOutputs()
	expect(audioRequest).toHaveBeenCalledWith("outputs", { devices: ["selected"] })
	await testAudioOutput(["draft"])
	expect(audioRequest).toHaveBeenCalledWith(
		"test-output",
		expect.objectContaining({ devices: ["draft"], volume: 0.4 }),
		undefined,
	)
	await applySpeechVolume()
	expect(audioRequest).toHaveBeenCalledWith("speech-volume", { volume: 0.4 })
	stopAudioPlayback()
	expect(audioCall).toHaveBeenCalledWith("stop-playback")
	await shutdownAudioPlayback()
	expect(audioRequest).toHaveBeenCalledWith("shutdown-playback")
})
it("does not reserve already-cancelled playback", async () => {
	const controller = new AbortController()
	controller.abort()
	await expect(playAudioFile("/owned/clip.wav", controller.signal)).rejects.toThrow()
	expect(audioCall).not.toHaveBeenCalled()
})
it("clears an unstarted reservation before completion callbacks when startup is canceled", async () => {
	const order: string[] = []
	const controller = new AbortController()
	vi.mocked(audioCall).mockImplementation((op) => {
		order.push(op)
	})
	vi.mocked(audioRequest).mockImplementation((op) => {
		order.push(op)
		return Promise.resolve(null)
	})
	const off = onSpeechPlaybackChange((playing) => {
		order.push(String(playing))
		if (playing) controller.abort()
	})
	try {
		await expect(playAudioFile("/fixture.wav", controller.signal)).rejects.toThrow()
		expect(order).toEqual(["reserve-playback", "true", "release-playback", "false"])
	} finally {
		off()
	}
})
