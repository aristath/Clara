import type { ChildProcess, ExecFileOptions } from "node:child_process"
import { promisify } from "node:util"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ run: vi.fn() }))
vi.mock("node:child_process", () => ({
	execFile: Object.assign(vi.fn(), { [Symbol.for("nodejs.util.promisify.custom")]: mocks.run }),
}))
vi.mock("node:fs/promises", () => ({
	stat: () => Promise.resolve({ size: 1 }),
	mkdtemp: vi.fn(),
	rm: vi.fn(),
	writeFile: vi.fn(),
}))
vi.mock("../chat/assets", () => ({ getAsset: () => ({ mimeType: "audio/wav" }), getAssetPath: () => "/fixture.wav" }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: () => ({}) }))
vi.mock("../core/users", () => ({ currentUserId: () => "test" }))

let child: ChildProcess | undefined
beforeEach(() => {
	vi.resetModules()
	mocks.run.mockReset()
	child = undefined
})
afterEach(async () => {
	vi.useRealTimers()
	if (child?.exitCode !== null || child.signalCode !== null) return
	const closed = new Promise<void>((resolve) => child!.once("close", () => resolve()))
	child.kill("SIGKILL")
	await closed
})

it("releases playback without retaining a kill timer when the player cannot spawn", async () => {
	vi.useFakeTimers()
	const original = await vi.importActual<typeof import("node:child_process")>("node:child_process")
	const exec = promisify(original.execFile)
	mocks.run.mockImplementation((command: string, args: string[], options: ExecFileOptions) => {
		if (command === "pactl")
			return Promise.resolve({
				stdout: args[0] === "get-default-sink" ? "test" : JSON.stringify([{ name: "test" }]),
				stderr: "",
			})
		const playing = exec(join(tmpdir(), `clara-missing-player-${randomUUID()}`), [], options)
		child = playing.child
		return playing
	})
	const playback = await import("./audio-output")
	await expect(playback.playAudioAsset("fixture")).rejects.toMatchObject({ code: "ENOENT" })
	expect(playback.isAudioPlaybackActive()).toBe(false)
	expect(vi.getTimerCount()).toBe(0)
})

it.each([false, true])(
	"waits for the playback child before cleanup (ignores SIGTERM: %s)",
	async (ignoreTermination) => {
		const original = await vi.importActual<typeof import("node:child_process")>("node:child_process")
		const exec = promisify(original.execFile)
		const playback = await import("./audio-output")
		const events = await import("./audio-playback-events")
		let ready!: () => void
		const started = new Promise<void>((resolve) => {
			ready = resolve
		})
		let closed = false
		mocks.run.mockImplementation((command: string, args: string[], options: ExecFileOptions) => {
			if (command === "pactl")
				return Promise.resolve({
					stdout: args[0] === "get-default-sink" ? "test" : JSON.stringify([{ name: "test" }]),
					stderr: "",
				})
			const playing = exec(
				process.execPath,
				[
					"-e",
					`process.on('SIGTERM', () => { ${ignoreTermination ? "" : "setTimeout(() => process.exit(0), 200)"} }); console.log('ready'); setInterval(() => {}, 1000)`,
				],
				options,
			)
			child = playing.child
			child.stdout!.once("data", ready)
			child.once("close", () => {
				closed = true
			})
			return playing
		})
		const notifications: boolean[] = []
		const off = events.onSpeechPlaybackChange((playing) => {
			if (!playing) expect(closed).toBe(true)
			notifications.push(playing)
		})
		const playing = playback.playAudioAsset("fixture")
		const assertion = expect(playing).rejects.toThrow("Playback stopped")
		try {
			await started
			let stopped = false
			const stopping = playback.shutdownAudioPlayback().then(() => {
				stopped = true
			})
			await new Promise<void>((resolve) => setTimeout(resolve, 25))
			expect(stopped).toBe(false)
			expect(playback.isAudioPlaybackActive()).toBe(true)
			expect(notifications).toEqual([true])
			await stopping
			await assertion
			expect(closed).toBe(true)
			expect(child?.signalCode).toBe(ignoreTermination ? "SIGKILL" : null)
			expect(playback.isAudioPlaybackActive()).toBe(false)
			expect(notifications).toEqual([true, false])
		} finally {
			off()
		}
	},
)

it("feeds live PCM to the player and releases the reservation only after the player exits", async () => {
	const original = await vi.importActual<typeof import("node:child_process")>("node:child_process")
	const exec = promisify(original.execFile)
	const playback = await import("./audio-output")
	const events = await import("./audio-playback-events")
	const changes: boolean[] = []
	const off = events.onSpeechPlaybackChange((value) => {
		changes.push(value)
	})
	mocks.run.mockImplementation((command: string, args: string[], options: ExecFileOptions) => {
		if (command === "pactl")
			return Promise.resolve({
				stdout: args[0] === "get-default-sink" ? "test" : JSON.stringify([{ name: "test" }]),
				stderr: "",
			})
		expect(command).toBe("pacat")
		expect(args).toContain("--rate=24000")
		const playing = exec(
			process.execPath,
			[
				"-e",
				"let n=0;process.stdin.on('data',x=>n+=x.length);process.stdin.on('end',()=>process.exit(n===8?0:1))",
			],
			options,
		)
		child = playing.child
		return playing
	})
	async function* pcm() {
		yield await Promise.resolve(Buffer.from([1, 0, 2, 0]))
		yield Buffer.from([3, 0, 4, 0])
	}
	try {
		await playback.playAudioStream(pcm())
		expect(changes).toEqual([true, false])
		expect(playback.isAudioPlaybackActive()).toBe(false)
	} finally {
		off()
	}
})

it("Stop aborts inference while live speech is still filling its first buffer", async () => {
	const original = await vi.importActual<typeof import("node:child_process")>("node:child_process")
	const exec = promisify(original.execFile)
	mocks.run.mockImplementation((command: string, args: string[], options: ExecFileOptions) => {
		if (command === "pactl")
			return Promise.resolve({
				stdout: args[0] === "get-default-sink" ? "test" : JSON.stringify([{ name: "test" }]),
				stderr: "",
			})
		const playing = exec(process.execPath, ["-e", "process.stdin.resume();setInterval(()=>{},1000)"], options)
		child = playing.child
		return playing
	})
	const playback = await import("./audio-output")
	let started!: () => void
	const ready = new Promise<void>((resolve) => {
		started = resolve
	})
	let aborted = false
	const pending = playback.playAudioStream(async function* (signal) {
		started()
		await new Promise<void>((resolve) =>
			signal.addEventListener(
				"abort",
				() => {
					aborted = true
					resolve()
				},
				{ once: true },
			),
		)
		signal.throwIfAborted()
		yield Buffer.alloc(2)
	})
	const failed = expect(pending).rejects.toThrow("Playback stopped")
	await ready
	playback.stopAudioPlayback()
	await failed
	expect(aborted).toBe(true)
	expect(playback.isAudioPlaybackActive()).toBe(false)
})
