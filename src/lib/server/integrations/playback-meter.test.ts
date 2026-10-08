import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ inputs: [] as unknown[], sinks: [] as unknown[], fail: false, spawn: vi.fn() }))
vi.mock("node:child_process", () => ({
	spawn: mocks.spawn,
	execFile: Object.assign(
		() => {
			throw new Error("Use the promise mock")
		},
		{
			[Symbol.for("nodejs.util.promisify.custom")]: (_command: string, args: string[]) => {
				if (mocks.fail) return Promise.reject(new Error("Audio server unavailable"))
				return Promise.resolve({
					stdout: JSON.stringify(args.includes("sinks") ? mocks.sinks : mocks.inputs),
					stderr: "",
				})
			},
		},
	),
}))
import { pcmPeak, shutdownPlaybackMeter, subscribePlaybackMeter, type PlaybackLevel } from "./playback-meter"

function heard(listener: ReturnType<typeof vi.fn<(level: PlaybackLevel) => void>>, peak: number): boolean {
	return listener.mock.calls.some(([level]) => Math.abs(level.peak - peak) < 0.00001 && level.available)
}

function child() {
	const process = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		kill: vi.fn(),
	})
	process.kill.mockImplementation(() => {
		queueMicrotask(() => process.emit("close", 0))
		return true
	})
	return process
}
function input(index: number, userId = "user-1", application = "Clara") {
	return {
		index,
		sink: 7,
		properties: { "application.name": application, "media.name": "Clara speech", "clara.user.id": userId },
	}
}
function pcm(...values: number[]) {
	const bytes = Buffer.alloc(values.length * 4)
	values.forEach((value, index) => bytes.writeFloatLE(value, index * 4))
	return bytes
}
function monitor(index: number): ReturnType<typeof child> {
	const call = mocks.spawn.mock.calls.findIndex(([, args]) =>
		(args as string[]).includes(`--monitor-stream=${index}`),
	)
	expect(call).toBeGreaterThanOrEqual(0)
	return mocks.spawn.mock.results[call].value as ReturnType<typeof child>
}
beforeEach(() => {
	mocks.inputs = []
	mocks.sinks = [{ index: 7, name: "speaker", monitor_source: "speaker.monitor" }]
	mocks.fail = false
	mocks.spawn.mockImplementation(child)
})
afterEach(() => {
	shutdownPlaybackMeter()
	vi.clearAllMocks()
})

it("measures signed PCM peaks, bounds overload and ignores nonfinite samples", () => {
	expect(pcmPeak(pcm(0.1, -0.6, Number.NaN, Infinity))).toBeCloseTo(0.6)
	expect(pcmPeak(pcm(2))).toBe(1)
	expect(pcmPeak(Buffer.alloc(3))).toBe(0)
})

it("monitors only the subscriber's Clara streams and sends numeric levels without raw audio", async () => {
	mocks.inputs = [input(1), input(2, "other"), input(3, "user-1", "Music"), input(4, "")]
	const listener = vi.fn<(level: PlaybackLevel) => void>()
	const off = subscribePlaybackMeter("user-1", listener)
	await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2))
	const stream = monitor(1)
	expect(mocks.spawn).toHaveBeenCalledWith("parec", expect.arrayContaining(["--device=speaker.monitor"]), {
		stdio: "pipe",
	})
	const bytes = pcm(0.1, -0.8)
	stream.stdout.write(bytes.subarray(0, 3))
	stream.stdout.write(bytes.subarray(3))
	await vi.waitFor(() => expect(heard(listener, 0.8)).toBe(true))
	off()
	expect(stream.kill).toHaveBeenCalledWith("SIGTERM")
})

it("isolates two clients, drops departed streams and releases readers on the final unsubscribe", async () => {
	mocks.inputs = [input(1), input(2, "other")]
	const first = vi.fn<(level: PlaybackLevel) => void>()
	const second = vi.fn<(level: PlaybackLevel) => void>()
	const offFirst = subscribePlaybackMeter("user-1", first)
	const offSecond = subscribePlaybackMeter("other", second)
	await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(3))
	monitor(1).stdout.write(pcm(0.4))
	monitor(2).stdout.write(pcm(0.9))
	await vi.waitFor(() => expect(heard(first, 0.4)).toBe(true))
	expect(heard(first, 0.9)).toBe(false)
	expect(heard(second, 0.9)).toBe(true)
	offFirst()
	await vi.waitFor(() => expect(monitor(1).kill).toHaveBeenCalled())
	expect(monitor(2).kill).not.toHaveBeenCalled()
	offSecond()
	expect(monitor(2).kill).toHaveBeenCalled()
})

it("returns to silence when frames stop and reports a failed audio service", async () => {
	mocks.inputs = [input(1)]
	const listener = vi.fn()
	const off = subscribePlaybackMeter("user-1", listener)
	await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2))
	monitor(1).stdout.write(pcm(0.5))
	await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ peak: 0.5, available: true }))
	listener.mockClear()
	await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ peak: 0, available: true }))
	mocks.fail = true
	await vi.waitFor(() => expect(listener).toHaveBeenCalledWith({ peak: 0, available: false }), { timeout: 2000 })
	off()
})

it("closes connected clients during shutdown so HTTP shutdown cannot wait on idle streams", () => {
	const close = vi.fn()
	subscribePlaybackMeter("user-1", vi.fn(), close)
	shutdownPlaybackMeter()
	expect(close).toHaveBeenCalledOnce()
	shutdownPlaybackMeter()
	expect(close).toHaveBeenCalledOnce()
})
