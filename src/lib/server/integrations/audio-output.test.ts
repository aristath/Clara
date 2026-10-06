import { afterEach, describe, expect, it, vi } from "vitest"
import { audioOutputs, playAudioAsset, stopAudioPlayback } from "./audio-output"
import { loadDeviceSettings } from "../core/settings"
import { getAsset } from "../chat/assets"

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
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn(() => ({ audioOutputDevice: "jabra-stable" })) }))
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
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioOutputDevice: "" } as ReturnType<
			typeof loadDeviceSettings
		>)
		await playAudioAsset("owned")
		expect(run).toHaveBeenCalledWith("paplay", expect.arrayContaining(["--device=other"]), expect.anything())
	})
	it("refuses a disconnected selection and never starts another speaker", async () => {
		devices()
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioOutputDevice: "missing" } as ReturnType<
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
