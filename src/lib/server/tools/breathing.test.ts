import { afterEach, expect, it, vi } from "vitest"
import { breathingTools } from "./breathing"
import { currentBreathingStatus, endBreathing, setBreathing } from "../integrations/breathing"
import { listBreathingPresets } from "../integrations/breathing-presets"

vi.mock("../integrations/breathing", () => ({
	setBreathing: vi.fn(),
	endBreathing: vi.fn(),
	currentBreathingStatus: vi.fn(() => ({ playing: true, inferenceRunning: false })),
}))
vi.mock("../integrations/breathing-presets", () => ({ listBreathingPresets: vi.fn() }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: () => ({ breathingVolume: 0.25 }) }))
const start = breathingTools.find((tool) => tool.name === "start_breathing")!
const preset = {
	version: 1 as const,
	description: "calm slow breathing",
	key: "calm slow breathing",
	filename: "calm-slow-breathing.wav",
	cyclesRequested: 3,
	durationSeconds: 6,
	createdAt: "2026-10-08T00:00:00Z",
	modelRevision: "pinned",
	adapter: "slow_breathing",
}
afterEach(() => vi.clearAllMocks())

it("starts continuous playback with defaults and forwards cancellation", async () => {
	vi.mocked(setBreathing).mockResolvedValue({
		preset,
		path: "/owned/preset.wav",
		cached: true,
		playing: true,
		playbackError: null,
	})
	const signal = new AbortController().signal
	expect(
		await start.execute({ description: preset.description }, { signal, parentJobId: "job", sessionId: "chat" }),
	).toMatchObject({
		ok: true,
		data: { filename: preset.filename, cached: true, playing: true, inferenceRunning: false },
	})
	expect(setBreathing).toHaveBeenCalledWith(preset.description, 3, 1, signal, { jobId: "job", sessionId: "chat" })
})

it("reports a saved preset when speakers fail, allowing a cache-only retry", async () => {
	vi.mocked(setBreathing).mockResolvedValue({
		preset,
		path: "/owned/preset.wav",
		cached: false,
		playing: false,
		playbackError: "speaker unavailable",
	})
	const result = await start.execute({ description: preset.description, cycles: "2", volume: "0.1" })
	expect(result).toMatchObject({
		ok: false,
		data: { filename: preset.filename, playing: false },
	})
	expect(typeof result === "string" ? result : result.text).toContain("the preset will be reused")
	expect(setBreathing).toHaveBeenCalledWith(preset.description, 2, 0.1, undefined, {
		jobId: undefined,
		sessionId: undefined,
	})
})

it("rejects invalid input before submitting generation", async () => {
	await expect(start.execute({ description: preset.description, volume: 2 })).rejects.toThrow(/volume/)
	await expect(start.execute({ description: "" })).rejects.toThrow()
	await expect(start.execute({ description: preset.description }, { signal: AbortSignal.abort() })).rejects.toThrow()
	expect(setBreathing).not.toHaveBeenCalled()
})

it("lists retained presets and temporarily pauses the owned stream", async () => {
	vi.mocked(listBreathingPresets).mockResolvedValue([preset])
	const listed = await breathingTools.find((tool) => tool.name === "breathing_presets")!.execute({})
	expect(JSON.parse(listed as string)).toEqual({ presets: [preset], status: currentBreathingStatus() })
	expect(await breathingTools.find((tool) => tool.name === "stop_breathing")!.execute({})).toMatchObject({ ok: true })
	expect(endBreathing).toHaveBeenCalledOnce()
	expect(endBreathing).toHaveBeenCalledWith(true)
})
