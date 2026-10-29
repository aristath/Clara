import { afterEach, describe, expect, it, vi } from "vitest"
import {
	audioOutputs,
	playAudioAsset,
	stopAudioPlayback,
	applySpeechVolume,
	shutdownAudioPlayback,
} from "./audio-output"
import { onSpeechPlaybackChange } from "./audio-playback-events"
import { loadDeviceSettings } from "../core/settings"
import { getAsset } from "../chat/assets"
import { EventEmitter } from "node:events"

const run = vi.hoisted(() =>
	vi.fn<
		(
			command: string,
			args: string[],
			options?: { signal?: AbortSignal; [key: string]: unknown },
		) => Promise<{ stdout: string; stderr: string }>
	>(),
)
vi.mock("node:child_process", () => ({
	execFile: Object.assign(
		() => {
			throw new Error("Use the promise mock")
		},
		{ [Symbol.for("nodejs.util.promisify.custom")]: run },
	),
}))
vi.mock("node:fs/promises", () => ({
	stat: vi.fn(() => Promise.resolve({ size: 1000 })),
	mkdtemp: vi.fn(),
	rm: vi.fn(),
	writeFile: vi.fn(),
}))
vi.mock("../chat/assets", () => ({
	getAsset: vi.fn(() => ({ mimeType: "audio/wav" })),
	getAssetPath: () => "/owned/clip.wav",
}))
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn(() => ({ audioOutputDevices: ["jabra-stable"] })) }))
vi.mock("../core/users", () => ({ currentUserId: () => "user-1" }))

function devices() {
	run.mockImplementation((command: string, args: string[]) =>
		Promise.resolve({
			stdout:
				command === "pactl"
					? args[0] === "get-default-sink"
						? "other\n"
						: JSON.stringify([
								{ name: "other", description: "Other speaker" },
								{ name: "jabra-stable", description: "Jabra SPEAK 510" },
							])
					: "",
			stderr: "",
		}),
	)
}
afterEach(() => vi.resetAllMocks())
describe("Clara host playback", () => {
	it("applies the saved speech gain and brackets playback with breathing pause/resume", async () => {
		devices()
		vi.mocked(loadDeviceSettings).mockReturnValue({
			audioOutputDevices: ["jabra-stable"],
			speechVolume: 0.4,
		} as ReturnType<typeof loadDeviceSettings>)
		const listener = vi.fn()
		const off = onSpeechPlaybackChange(listener)
		try {
			await playAudioAsset("owned")
			expect(listener.mock.calls).toEqual([[true], [false]])
			expect(run).toHaveBeenCalledWith("paplay", expect.arrayContaining(["--volume=26214"]), expect.anything())
			const paplayOrder =
				run.mock.invocationCallOrder[run.mock.calls.findIndex(([command]) => command === "paplay")]
			expect(listener.mock.invocationCallOrder[0]).toBeLessThan(paplayOrder)
			expect(listener.mock.invocationCallOrder[1]).toBeGreaterThan(paplayOrder)
		} finally {
			off()
		}
	})
	it("updates an active speech stream's gain without changing unrelated streams", async () => {
		devices()
		const normal = run.getMockImplementation()!
		let complete!: (value: { stdout: string; stderr: string }) => void
		const child = Object.assign(new EventEmitter(), { pid: 42, exitCode: 0, signalCode: null })
		run.mockImplementation((command, args, options) => {
			if (command === "paplay")
				return Object.assign(
					new Promise<{ stdout: string; stderr: string }>((resolve) => {
						complete = (value) => {
							resolve(value)
							child.emit("close")
						}
					}),
					{ child },
				)
			if (args.includes("sink-inputs"))
				return Promise.resolve({
					stdout: JSON.stringify([
						{ index: 9, properties: { "application.process.id": "42" } },
						{ index: 10, properties: { "application.process.id": "99" } },
					]),
					stderr: "",
				})
			return normal(command, args, options)
		})
		const playing = playAudioAsset("owned")
		await vi.waitFor(() => expect(complete).toBeDefined())
		vi.mocked(loadDeviceSettings).mockReturnValue({ speechVolume: 0 } as ReturnType<typeof loadDeviceSettings>)
		await applySpeechVolume()
		expect(
			run.mock.calls.filter(([, args]) => args[0] === "set-sink-input-volume").map(([, args]) => args),
		).toEqual([["set-sink-input-volume", "9", "0"]])
		complete({ stdout: "", stderr: "" })
		await playing
	})
	it("enumerates stable names and sends playback to the saved sink, independent of the default", async () => {
		devices()
		expect(await audioOutputs()).toMatchObject({
			outputs: [
				{ id: "other", isDefault: true },
				{ id: "jabra-stable", isDefault: false },
			],
		})
		await playAudioAsset("owned")
		expect(run).toHaveBeenCalledWith(
			"paplay",
			expect.arrayContaining([
				"--device=jabra-stable",
				"--property=node.dont-fallback=true",
				"--property=node.dont-reconnect=true",
				"/owned/clip.wav",
			]),
			expect.objectContaining({ timeout: 180_000 }),
		)
	})
	it("uses the current system default only when that option is selected", async () => {
		devices()
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioOutputDevices: [] as string[] } as ReturnType<
			typeof loadDeviceSettings
		>)
		await playAudioAsset("owned")
		expect(run).toHaveBeenCalledWith("paplay", expect.arrayContaining(["--device=other"]), expect.anything())
	})
	it("refuses a disconnected selection and never starts another speaker", async () => {
		devices()
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioOutputDevices: ["missing"] } as ReturnType<
			typeof loadDeviceSettings
		>)
		await expect(playAudioAsset("owned")).rejects.toThrow(/disconnected/)
		expect(run.mock.calls.some(([command]) => command === "paplay")).toBe(false)
	})
	it("rejects missing and non-audio assets before invoking audio commands", async () => {
		vi.mocked(getAsset).mockReturnValue(null)
		await expect(playAudioAsset("another-users-asset")).rejects.toThrow(/not found/)
		vi.mocked(getAsset).mockReturnValue({ mimeType: "image/png" } as ReturnType<typeof getAsset>)
		await expect(playAudioAsset("image")).rejects.toThrow(/not audio/)
		expect(run).not.toHaveBeenCalled()
	})
	it("prevents overlapping playback, stops the stream, and releases the reservation", async () => {
		devices()
		const normal = run.getMockImplementation()!
		run.mockImplementation((command, args, options) =>
			command !== "paplay"
				? normal(command, args, options)
				: new Promise((_, reject) =>
						options!.signal!.addEventListener("abort", () => reject(new Error("aborted"))),
					),
		)
		const first = playAudioAsset("owned")
		await vi.waitFor(() => expect(run.mock.calls.some(([command]) => command === "paplay")).toBe(true))
		await expect(playAudioAsset("owned")).rejects.toThrow(/already playing/)
		stopAudioPlayback()
		await expect(first).rejects.toThrow(/stopped/)
		devices()
		await expect(playAudioAsset("owned")).resolves.toBeUndefined()
	})
})

it("waits for host playback cleanup during shutdown and refuses a new stream", async () => {
	devices()
	const normal = run.getMockImplementation()!
	let stopped = false
	run.mockImplementation((command, args, options) =>
		command !== "paplay"
			? normal(command, args, options)
			: new Promise((_, reject) =>
					options!.signal!.addEventListener("abort", () => {
						stopped = true
						reject(new Error("aborted"))
					}),
				),
	)
	const playing = playAudioAsset("owned")
	const assertion = expect(playing).rejects.toThrow(/stopped/)
	await vi.waitFor(() => expect(run.mock.calls.some(([command]) => command === "paplay")).toBe(true))
	await shutdownAudioPlayback()
	await assertion
	expect(stopped).toBe(true)
	await expect(playAudioAsset("owned")).rejects.toThrow("Clara is shutting down")
})
