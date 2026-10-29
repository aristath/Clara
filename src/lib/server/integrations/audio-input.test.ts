import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it, vi } from "vitest"
import { audioInputs, recordAudioAsset, stopAudioRecording } from "./audio-input"
import { loadDeviceSettings } from "../core/settings"
import { subscribeInputMeter } from "./input-meter"

const mocks = vi.hoisted(() => ({
	exec: vi.fn<(_command: string, args: string[]) => Promise<{ stdout: string }>>(),
	spawn: vi.fn(),
	save: vi.fn(),
}))
vi.mock("node:child_process", () => ({
	execFile: Object.assign(
		() => {
			throw new Error("Use the promise mock")
		},
		{ [Symbol.for("nodejs.util.promisify.custom")]: mocks.exec },
	),
	spawn: mocks.spawn,
}))
vi.mock("../core/settings", () => ({ loadDeviceSettings: vi.fn(() => ({ audioInputDevices: ["jabra"] })) }))
vi.mock("../core/users", () => ({ currentUserId: () => "user-1" }))
vi.mock("../chat/assets", () => ({ saveAssetBuffer: mocks.save }))
function devices() {
	mocks.exec.mockImplementation((_command, args) =>
		Promise.resolve({
			stdout:
				args[0] === "get-default-source"
					? "other"
					: JSON.stringify([
							{ name: "other", description: "Other" },
							{ name: "jabra", description: "Jabra" },
							{ name: "speaker.monitor", description: "Speaker monitor" },
						]),
		}),
	)
	mocks.save.mockResolvedValue({ id: "saved" })
}
afterEach(() => vi.resetAllMocks())
describe("host microphone capture", () => {
	it("meters a tool recording and clears the level when recording is cancelled", async () => {
		devices()
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			kill: vi.fn(() => {
				queueMicrotask(() => child.emit("close", null, "SIGTERM"))
				return true
			}),
		})
		mocks.spawn.mockReturnValue(child)
		const levels = vi.fn()
		const off = subscribeInputMeter("user-1", levels)
		const pending = recordAudioAsset(5, "jabra")
		try {
			await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce())
			const bytes = Buffer.alloc(2)
			bytes.writeInt16LE(-16384)
			child.stdout.emit("data", bytes.subarray(0, 1))
			child.stdout.emit("data", bytes.subarray(1))
			await vi.waitFor(() => expect(levels).toHaveBeenCalledWith({ peak: 0.5, available: true }))
		} finally {
			stopAudioRecording()
			await expect(pending).rejects.toThrow(/cancelled/)
			off()
		}
		expect(levels).toHaveBeenLastCalledWith({ peak: 0, available: false })
		expect(mocks.save).not.toHaveBeenCalled()
	})
	it("excludes speaker monitors and identifies the current default", async () => {
		devices()
		expect(await audioInputs()).toMatchObject({
			inputs: [
				{ id: "other", isDefault: true },
				{ id: "jabra", isDefault: false },
			],
		})
	})
	it("refuses a disconnected selection without switching microphones", async () => {
		devices()
		vi.mocked(loadDeviceSettings).mockReturnValue({ audioInputDevices: ["missing"] } as ReturnType<
			typeof loadDeviceSettings
		>)
		await expect(recordAudioAsset(1)).rejects.toThrow(/disconnected/)
		expect(mocks.spawn).not.toHaveBeenCalled()
	})
	it("records exactly the requested samples on the explicit source, then reaps and saves a WAV", async () => {
		devices()
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			kill: vi.fn(() => {
				queueMicrotask(() => child.emit("close", null, "SIGTERM"))
				return true
			}),
		})
		mocks.spawn.mockImplementation(() => {
			queueMicrotask(() => {
				child.stdout.emit("data", Buffer.alloc(1))
				child.stdout.emit("data", Buffer.alloc(63999))
			})
			return child
		})
		const live: Buffer[] = []
		const result = await recordAudioAsset(1, "jabra", undefined, (bytes) => live.push(bytes))
		expect(live.every((bytes) => bytes.length % 2 === 0)).toBe(true)
		expect(Buffer.concat(live).length).toBe(32000)
		expect(result).toMatchObject({ asset: { id: "saved" }, device: "jabra", durationMs: 1000 })
		expect(mocks.spawn).toHaveBeenCalledWith(
			"parec",
			expect.arrayContaining([
				"--device=jabra",
				"--property=node.dont-fallback=true",
				"--property=node.dont-reconnect=true",
			]),
			expect.anything(),
		)
		const bytes = mocks.save.mock.calls[0][0] as Buffer
		expect(bytes.length).toBe(32044)
		expect(bytes.toString("ascii", 0, 4)).toBe("RIFF")
		expect(child.kill).toHaveBeenCalledWith("SIGTERM")
	})
	it("cancels and releases capture without saving a partial recording", async () => {
		devices()
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			kill: vi.fn(() => {
				queueMicrotask(() => child.emit("close", null, "SIGTERM"))
				return true
			}),
		})
		mocks.spawn.mockReturnValue(child)
		const pending = recordAudioAsset(5, "jabra")
		await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled())
		stopAudioRecording()
		await expect(pending).rejects.toThrow(/cancelled/)
		expect(mocks.save).not.toHaveBeenCalled()
	})
})
