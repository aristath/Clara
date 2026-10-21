import { afterEach, expect, it, vi } from "vitest"
import { LightingController } from "./controller"
import { expandColors } from "./animations"
import { controlledAnimation } from "./parameterized"
import type { Frame, LightingDevice } from "./openrgb"

const controllers: LightingController[] = []
afterEach(async () => {
	await Promise.all(controllers.splice(0).map((c) => c.shutdown()))
})

function setup() {
	let colors = expandColors(["800000", "000080"])
	const writes: Frame[] = []
	const devices: LightingDevice[] = []
	const connect = vi.fn((): Promise<LightingDevice> => {
		let closed = false
		const device = {
			read: vi.fn(() => {
				if (closed) throw new Error("closed")
				return Promise.resolve([...colors])
			}),
			prepare: vi.fn(() => Promise.resolve()),
			write: vi.fn((frame: Frame) => {
				if (closed) throw new Error("closed")
				colors = [...frame]
				writes.push([...frame])
				return Promise.resolve()
			}),
			close: vi.fn(() => {
				closed = true
			}),
		}
		devices.push(device)
		return Promise.resolve(device)
	})
	const controller = new LightingController(connect)
	controllers.push(controller)
	return { controller, connect, writes, devices, colors: () => colors }
}
const program = (repeat = 0) => ({
	name: "test",
	description: "Test",
	repeat,
	steps: [
		{ colors: ["ff0000"], hold_ms: 60 },
		{ colors: ["0000ff"], fade_ms: 100, hold_ms: 60 },
	],
})

it("changes one fan while preserving the other, and status is read-only", async () => {
	const { controller, colors, writes } = setup()
	await controller.set({ color: "00ff00", target: "top" })
	await vi.waitFor(() => expect(controller.playback().playing).toBe(false))
	expect(colors()).toEqual(expandColors(["00ff00", "000080"]))
	const count = writes.length
	expect((await controller.status()).connected).toBe(true)
	expect(writes.length).toBe(count)
})

it("runs and completes a fade asynchronously, reaching the exact final frame", async () => {
	const { controller, writes, colors } = setup()
	expect((await controller.set({ color: "ffffff", transition_ms: 120 })).playing).toBe(true)
	await vi.waitFor(() => expect(controller.playback().playing).toBe(false))
	expect(writes.length).toBeGreaterThan(2)
	expect(colors()).toEqual(expandColors(["ffffff"]))
})

it("loops until stopped and does not write any stale frames after replacement", async () => {
	const { controller, writes, colors } = setup()
	await controller.play(program())
	await vi.waitFor(() => expect(writes.length).toBeGreaterThan(4))
	expect(controller.playback().playing).toBe(true)
	await controller.set({ color: "123456" })
	await vi.waitFor(() => expect(controller.playback().playing).toBe(false))
	const count = writes.length
	await new Promise((resolve) => setTimeout(resolve, 150))
	expect(writes.length).toBe(count)
	expect(colors()).toEqual(expandColors(["123456"]))
})

it("invalid programs leave the current loop running; stop holds its last frame", async () => {
	const { controller, colors } = setup()
	await controller.play(program())
	await expect(controller.set({ color: "bad" })).rejects.toThrow()
	expect(controller.playback().playing).toBe(true)
	await controller.stop()
	const held = [...colors()]
	await new Promise((resolve) => setTimeout(resolve, 100))
	expect(colors()).toEqual(held)
	expect(controller.playback().playing).toBe(false)
})

it("reports startup failures rather than claiming the LEDs changed", async () => {
	const { controller, connect } = setup()
	connect.mockRejectedValueOnce(new Error("SDK offline"))
	await expect(controller.play(program())).rejects.toThrow("SDK offline")
	expect(controller.playback()).toMatchObject({ playing: false, last_error: "SDK offline" })
})

it("reports errors after acceptance and shuts down active loops before refusing new playback", async () => {
	const { controller, devices } = setup()
	await controller.play(program())
	vi.mocked(devices[0].write).mockRejectedValueOnce(new Error("USB unavailable"))
	await vi.waitFor(() => expect(controller.playback().last_error).toBe("USB unavailable"))
	await controller.play(program())
	await controller.shutdown()
	expect(controller.playback().playing).toBe(false)
	await expect(controller.play(program())).rejects.toThrow("shutting down")
})

it("cancels an initial connection during shutdown and cannot revive playback later", async () => {
	const { controller, connect, devices } = setup()
	const device = await connect()
	let resolve!: (device: LightingDevice) => void
	connect.mockImplementationOnce(
		() =>
			new Promise((r) => {
				resolve = r
			}),
	)
	const playing = controller.play(program())
	const rejected = expect(playing).rejects.toThrow()
	await vi.waitFor(() => expect(resolve).toBeTypeOf("function"))
	const closing = controller.shutdown()
	resolve(device)
	await closing
	await rejected
	expect(controller.playback().playing).toBe(false)
	expect(devices[0].write).not.toHaveBeenCalled()
})

it("keeps the other fan fixed throughout a parameterized animation and reports its BPM", async () => {
	const { controller, writes } = setup()
	const { animation, controls } = controlledAnimation({ type: "heartbeat", colors: ["000000", "aaaaaa"], rate: 90 })
	await controller.play(animation, undefined, { target: "top", controls })
	await vi.waitFor(() => expect(writes.length).toBeGreaterThan(3))
	expect(controller.playback().animation).toMatchObject({ type: "heartbeat", rate: 90, colors: ["000000", "aaaaaa"] })
	await controller.stop()
	for (const frame of writes) expect(frame.slice(12)).toEqual(Array<string>(12).fill("000080"))
})
