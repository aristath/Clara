import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { breathingStatus, startBreathing, stopBreathing, applyBreathingVolume } from "./breathing-output"
import { notifySpeechPlayback } from "./audio-playback-events"
import type { BreathingPreset } from "./breathing-output"

const mocks = vi.hoisted(() => ({
	spawn: vi.fn<() => ReturnType<typeof player>>(),
	user: "user-1",
	speech: false,
	volume: 0.25,
	outputs: vi.fn(),
}))
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }))
vi.mock("../core/users", () => ({ currentUserId: () => mocks.user }))
vi.mock("../core/settings", () => ({
	loadDeviceSettings: () => ({ audioOutputDevices: ["jabra"], breathingVolume: mocks.volume }),
}))
vi.mock("./audio-output", () => ({ audioOutputs: mocks.outputs, isAudioPlaybackActive: () => mocks.speech }))

function player(ready = true) {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
	})
	child.kill.mockImplementation((signal = "SIGTERM") => {
		queueMicrotask(() => child.emit("close", null, signal))
		return true
	})
	if (ready) setTimeout(() => child.stdout.write('{"ready": true}\n'), 0)
	return child
}
const preset = { description: "slow breathing", filename: "slow-breathing.wav" } as BreathingPreset
function control(child: ReturnType<typeof player>): string {
	const bytes: unknown = child.stdin.read()
	if (!Buffer.isBuffer(bytes)) throw new Error("Expected a control message")
	return bytes.toString()
}
function spawnedPlayer(index = 0): ReturnType<typeof player> {
	const result = mocks.spawn.mock.results[index]
	if (result.type !== "return") throw new Error("Expected a spawned player")
	return result.value
}
beforeEach(() => {
	mocks.user = "user-1"
	mocks.speech = false
	mocks.volume = 0.25
	mocks.outputs.mockResolvedValue({ outputs: [{ id: "jabra", available: true }] })
	mocks.spawn.mockImplementation(() => player())
})
afterEach(async () => {
	mocks.user = "user-1"
	await stopBreathing()
	vi.clearAllMocks()
})

it("starts on the saved output, continues after the caller returns, and stops explicitly", async () => {
	await startBreathing(preset, "/owned/slow-breathing.wav", 0.25)
	expect(breathingStatus()).toMatchObject({ playing: true, inferenceRunning: false, device: "jabra" })
	expect(mocks.spawn).toHaveBeenCalledWith("python3", expect.arrayContaining(["--device", "jabra"]), {
		stdio: "pipe",
	})
	const child = spawnedPlayer()
	await stopBreathing()
	expect(child.kill).toHaveBeenCalledWith("SIGTERM")
	expect(breathingStatus()).toMatchObject({ playing: false })
})

it("mutes background breathing for foreground speech and resumes afterward", async () => {
	await startBreathing(preset, "/owned/slow.wav", 0.25)
	const child = spawnedPlayer()
	expect(control(child)).toContain('"muted":false')
	mocks.speech = true
	await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThan(0))
	expect(control(child)).toContain('"muted":true')
	mocks.speech = false
	await vi.waitFor(() => expect(child.stdin.readableLength).toBeGreaterThan(0))
	expect(control(child)).toContain('"muted":false')
})

it("changes the live breath gain without restarting the loop and immediately pauses for speech", async () => {
	await startBreathing(preset, "/owned/slow.wav", 1)
	const child = spawnedPlayer()
	const writes = vi.spyOn(child.stdin, "write")
	control(child)
	applyBreathingVolume(0.6)
	expect(writes).toHaveBeenLastCalledWith('{"volume":0.6}\n')
	expect(breathingStatus()).toMatchObject({ volume: 0.6 })
	mocks.speech = true
	await notifySpeechPlayback(true)
	expect(writes).toHaveBeenLastCalledWith('{"muted":true}\n')
	mocks.speech = false
	await notifySpeechPlayback(false)
	expect(writes).toHaveBeenLastCalledWith('{"muted":false}\n')
	expect(mocks.spawn).toHaveBeenCalledOnce()
})

it("keeps tool gain relative to the saved volume and respects a muted channel", async () => {
	mocks.volume = 0
	await startBreathing(preset, "/owned/slow.wav", 0.5)
	const child = spawnedPlayer()
	expect(breathingStatus()).toMatchObject({ volume: 0 })
	expect(mocks.spawn).toHaveBeenCalledWith("python3", expect.arrayContaining(["--volume", "0"]), {
		stdio: "pipe",
	})
	control(child)
	applyBreathingVolume(0.6)
	expect(control(child)).toContain('"volume":0.3')
	applyBreathingVolume(0)
	expect(control(child)).toContain('"volume":0')
	expect(mocks.spawn).toHaveBeenCalledOnce()
})

it("prevents another user from inspecting, replacing, or stopping the stream", async () => {
	await startBreathing(preset, "/owned/slow.wav", 0.25)
	mocks.user = "other"
	expect(breathingStatus()).toEqual({ playing: false, error: null })
	await expect(stopBreathing()).rejects.toThrow(/another user/)
	await expect(startBreathing(preset, "/other/slow.wav", 0.25)).rejects.toThrow(/another user/)
})

it("stops the previous stream before starting its replacement", async () => {
	await startBreathing(preset, "/owned/slow.wav", 0.25)
	const old = spawnedPlayer()
	await startBreathing(preset, "/owned/slow.wav", 0.5)
	expect(old.kill).toHaveBeenCalledWith("SIGTERM")
	expect(mocks.spawn).toHaveBeenCalledTimes(2)
	expect(breathingStatus()).toMatchObject({ playing: true, volume: 0.125 })
})

it("refuses missing outputs and invalid volume without starting a worker", async () => {
	mocks.outputs.mockResolvedValue({ outputs: [] })
	await expect(startBreathing(preset, "/owned/slow.wav", 0.25)).rejects.toThrow(/unavailable/)
	await expect(startBreathing(preset, "/owned/slow.wav", 2)).rejects.toThrow(/volume/)
	expect(mocks.spawn).not.toHaveBeenCalled()
})

it("releases playback and reports an output failure without regenerating", async () => {
	await startBreathing(preset, "/owned/slow.wav", 0.25)
	const child = spawnedPlayer()
	child.stderr.write("sink disconnected")
	child.emit("close", 1, null)
	expect(breathingStatus()).toEqual({ playing: false, error: "sink disconnected" })
})

it("cancels startup and kills its worker", async () => {
	mocks.spawn.mockImplementationOnce(() => player(false))
	const controller = new AbortController()
	const result = startBreathing(preset, "/owned/slow.wav", 0.25, controller.signal)
	await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled())
	controller.abort()
	await expect(result).rejects.toThrow(/cancelled/)
	expect(spawnedPlayer().kill).toHaveBeenCalledWith("SIGKILL")
	expect(breathingStatus()).toMatchObject({ playing: false })
})

it("lets an expiry fade reach silence before releasing the player", async () => {
	await startBreathing(preset, "/owned/slow.wav", 1, undefined, true, false, 300)
	expect(mocks.spawn).toHaveBeenCalledWith("python3", expect.arrayContaining(["--fade-in-ms", "300"]), {
		stdio: "pipe",
	})
	const child = spawnedPlayer()
	control(child)
	const commands: string[] = []
	child.stdin.on("data", (chunk: Buffer) => {
		commands.push(chunk.toString())
		if (chunk.toString().includes("fadeOutMilliseconds")) queueMicrotask(() => child.emit("close", 0, null))
	})
	await stopBreathing(300)
	expect(commands.join("")).toContain('"fadeOutMilliseconds":300')
	expect(child.kill).not.toHaveBeenCalled()
	expect(breathingStatus()).toMatchObject({ playing: false })
})
