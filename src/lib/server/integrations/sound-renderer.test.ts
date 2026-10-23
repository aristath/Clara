import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import type { SoundCatalog } from "@clara/shared"

const playback = vi.hoisted(() => ({ play: vi.fn() }))
vi.mock("./audio-output", () => ({ playAudioFile: playback.play }))
vi.mock("./breathing", () => ({
	startSoundLoop: vi.fn().mockResolvedValue(undefined),
	restoreDefaultBreathing: vi.fn().mockResolvedValue(undefined),
}))
import { startSoundLoop } from "./breathing"
import { loadSoundCatalog } from "./sound-library"
import { playSoundSequence, renderSoundSequence, stopSoundPlayback } from "./sound-renderer"
import { runWithUserContext } from "../core/users"

let directory: string | undefined
afterAll(async () => {
	if (directory) await rm(directory, { recursive: true, force: true })
})

async function catalog(): Promise<SoundCatalog> {
	const catalog = await loadSoundCatalog()
	const first = catalog.recordings.find((item) => item.file === "v1-laugh-short-01.opus")!
	const second = catalog.recordings.find((item) => item.file === "v1-throat-cleaning-01.opus")!
	return {
		revision: "test",
		recordings: [
			{ ...first, name: "laugh", enabled: true },
			{ ...second, name: "clean-throat", enabled: true },
		],
		presets: [],
	}
}

it("renders real Opus recordings in order with sample-exact silent pauses and a decodable WAV", async () => {
	const source = await catalog()
	const result = await renderSoundSequence("laugh pause-1s clean-throat pause-500ms laugh", { catalog: source })
	expect(result.steps.map((step) => step.name)).toEqual([
		"laugh",
		"pause-1000ms",
		"clean-throat",
		"pause-500ms",
		"laugh",
	])
	expect(result.steps[1].endSeconds - result.steps[1].startSeconds).toBeCloseTo(1, 8)
	expect(result.steps[3].endSeconds - result.steps[3].startSeconds).toBeCloseTo(0.5, 8)
	for (const step of result.steps.filter((item) => item.type === "pause")) {
		const start = 44 + Math.round(step.startSeconds * 48000) * 2
		const end = 44 + Math.round(step.endSeconds * 48000) * 2
		expect(result.audio.subarray(start, end).every((sample) => sample === 0)).toBe(true)
	}
	expect(result.audio.length).toBe(44 + Math.round(result.durationSeconds * 48000) * 2)
	directory = await mkdtemp(join(tmpdir(), "clara-sfx-render-test-"))
	const file = join(directory, "rendered.wav")
	await writeFile(file, result.audio)
	const decoded = execFileSync("ffmpeg", ["-v", "error", "-xerror", "-i", file, "-f", "s16le", "pipe:1"])
	expect(decoded).toEqual(result.audio.subarray(44))
})

it("does not play invalid sequences and cleans temporary audio after success or cancellation", async () => {
	await expect(playSoundSequence("missing-sound")).rejects.toThrow("missing-sound")
	expect(playback.play).not.toHaveBeenCalled()
	const source = await catalog()
	let renderedPath = ""
	playback.play.mockImplementation(async (path: string) => {
		renderedPath = path
		expect((await readFile(path)).subarray(0, 4).toString()).toBe("RIFF")
	})
	await playSoundSequence("laugh", undefined, { catalog: source })
	await expect(readFile(renderedPath)).rejects.toMatchObject({ code: "ENOENT" })
	playback.play.mockRejectedValueOnce(new Error("Playback stopped"))
	await expect(playSoundSequence("laugh", undefined, { catalog: source })).rejects.toThrow("stopped")
	const controller = new AbortController()
	controller.abort()
	await expect(renderSoundSequence("laugh", { catalog: source, signal: controller.signal })).rejects.toThrow()
})

it("renders exactly one random alternative followed by the remaining sequence", async () => {
	const result = await renderSoundSequence("oneOf(laugh,clean-throat) pause-100ms laugh", {
		catalog: await catalog(),
	})
	expect(result.steps).toHaveLength(3)
	expect(["laugh", "clean-throat"]).toContain(result.steps[0].name)
	expect(result.steps[0].type).toBe("sound")
	expect(result.steps[1].name).toBe("pause-100ms")
	expect(result.steps[1].endSeconds - result.steps[1].startSeconds).toBeCloseTo(0.1, 8)
	expect(result.steps[2].name).toBe("laugh")
	await expect(renderSoundSequence("oneOf(laugh,missing)", { catalog: await catalog() })).rejects.toThrow("missing")
})

it("bounds a rendered performance before allocating a huge pause", async () => {
	await expect(renderSoundSequence("laugh pause-999999999s", { catalog: await catalog() })).rejects.toThrow(
		"three minutes",
	)
})

it("cancels an owned performance, preserves another user's playback, and releases admission afterward", async () => {
	const source = await catalog()
	let ready!: () => void
	const started = new Promise<void>((resolve) => {
		ready = resolve
	})
	let signal: AbortSignal | undefined
	playback.play.mockImplementation((_path: string, playbackSignal: AbortSignal) => {
		signal = playbackSignal
		ready()
		return new Promise<void>((_resolve, reject) =>
			playbackSignal.addEventListener("abort", () => reject(new Error("Cancelled")), { once: true }),
		)
	})
	const playing = runWithUserContext("user-1", () => playSoundSequence("laugh", undefined, { catalog: source }))
	const assertion = expect(playing).rejects.toThrow("Cancelled")
	await started
	await runWithUserContext("other", () => stopSoundPlayback())
	expect(signal?.aborted).toBe(false)
	await expect(playSoundSequence("laugh", undefined, { catalog: source })).rejects.toMatchObject({ status: 409 })
	await runWithUserContext("user-1", () => stopSoundPlayback())
	await assertion
	playback.play.mockResolvedValue(undefined)
	await expect(playSoundSequence("laugh", undefined, { catalog: source })).resolves.toHaveProperty("durationSeconds")
})

it("starts a named looping preset once and returns without reserving foreground playback", async () => {
	const source = await catalog()
	source.presets.push({
		name: "relaxed",
		description: "",
		sequence: "oneOf(laugh,clean-throat) pause-1s",
		loop: true,
		enabled: true,
	})
	const count = playback.play.mock.calls.length
	expect(await playSoundSequence("relaxed", undefined, { catalog: source })).toEqual({
		looping: true,
		name: "relaxed",
		durationSeconds: 30,
	})
	expect(startSoundLoop).toHaveBeenCalledWith(
		"relaxed",
		source,
		expect.any(AbortSignal),
		undefined,
		30_000,
		undefined,
		undefined,
	)
	expect(playback.play.mock.calls).toHaveLength(count)
	const cycle = await renderSoundSequence("relaxed", { catalog: source })
	expect(cycle.steps).toHaveLength(2)
})

it("cancels a loop while its worker is starting and releases admission", async () => {
	const source = await catalog()
	source.presets.push({ name: "relaxed", description: "", sequence: "laugh pause-1s", loop: true, enabled: true })
	let ready!: () => void
	const started = new Promise<void>((resolve) => {
		ready = resolve
	})
	vi.mocked(startSoundLoop).mockImplementationOnce((_name, _catalog, signal) => {
		ready()
		return new Promise<void>((_resolve, reject) =>
			signal!.addEventListener("abort", () => reject(new Error("Loop startup cancelled")), { once: true }),
		)
	})
	const playing = playSoundSequence("relaxed", undefined, { catalog: source })
	const cancelled = expect(playing).rejects.toThrow("Loop startup cancelled")
	await started
	await stopSoundPlayback()
	await cancelled
	expect(await playSoundSequence("relaxed", undefined, { catalog: source })).toEqual({
		looping: true,
		name: "relaxed",
		durationSeconds: 30,
	})
})

it("forwards a duration override to a loop and rejects invalid durations before starting audio", async () => {
	const source = await catalog()
	source.presets.push({ name: "fast", description: "", sequence: "laugh", loop: true, enabled: true })
	expect(await playSoundSequence("fast", undefined, { catalog: source, duration: "20s", messageId: 42 })).toEqual({
		looping: true,
		name: "fast",
		durationSeconds: 20,
	})
	expect(startSoundLoop).toHaveBeenLastCalledWith(
		"fast",
		source,
		expect.any(AbortSignal),
		undefined,
		20_000,
		undefined,
		42,
	)
	const calls = vi.mocked(startSoundLoop).mock.calls.length
	await expect(playSoundSequence("fast", undefined, { catalog: source, duration: "forever" })).rejects.toThrow(
		"Duration",
	)
	expect(vi.mocked(startSoundLoop).mock.calls).toHaveLength(calls)
})

it("stops only the requested replay and leaves a different foreground performance running", async () => {
	const source = await catalog()
	let ready!: () => void
	const started = new Promise<void>((resolve) => {
		ready = resolve
	})
	let playingSignal: AbortSignal | undefined
	playback.play.mockImplementation((_path: string, signal: AbortSignal) => {
		playingSignal = signal
		ready()
		return new Promise<void>((_resolve, reject) =>
			signal.addEventListener("abort", () => reject(new Error("Stopped replay")), { once: true }),
		)
	})
	const promise = playSoundSequence("laugh", undefined, { catalog: source, playbackId: "manual-request" })
	const stopped = expect(promise).rejects.toThrow("Stopped replay")
	await started
	await stopSoundPlayback("stale-request")
	expect(playingSignal?.aborted).toBe(false)
	await stopSoundPlayback("manual-request")
	await stopped
	expect(playingSignal?.aborted).toBe(true)
})
