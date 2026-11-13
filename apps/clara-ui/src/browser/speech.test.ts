import { describe, expect, it } from "vitest"
import { bufferedPcm } from "./speech.js"

describe("speech prebuffer", () => {
	it("starts short clips at EOF without waiting for 1.5 seconds of audio", async () => {
		async function* source() {
			yield await Promise.resolve(new Uint8Array([1, 0]))
		}
		const received = []
		for await (const chunk of bufferedPcm(source(), new AbortController().signal)) received.push(...chunk)
		expect(received).toEqual([1, 0])
	})
	it("waits for the initial buffer, bounds read-ahead and preserves every byte", async () => {
		const controller = new AbortController()
		let produced = 0
		async function* source() {
			for (let i = 0; i < 100; i++) {
				produced++
				yield await Promise.resolve(new Uint8Array([i, 0]))
			}
		}
		const stream = bufferedPcm(source(), controller.signal, 6)
		const first = await stream.next()
		if (first.done) throw new Error("Missing first PCM frame")
		expect(first.value).toEqual(new Uint8Array([0, 0]))
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(produced).toBeLessThanOrEqual(8)
		const received = [...first.value]
		for await (const chunk of stream) received.push(...chunk)
		expect(received).toEqual(Array.from({ length: 100 }, (_, i) => [i, 0]).flat())
	})
	it("refills after starvation and releases a cancelled wait", async () => {
		const controller = new AbortController()
		let release!: () => void
		const stalled = new Promise<void>((resolve) => {
			release = resolve
		})
		async function* source() {
			yield await Promise.resolve(new Uint8Array([1, 0]))
			yield await Promise.resolve(new Uint8Array([2, 0]))
			await stalled
			yield await Promise.resolve(new Uint8Array([3, 0]))
		}
		const stream = bufferedPcm(source(), controller.signal, 4)
		expect((await stream.next()).value).toEqual(new Uint8Array([1, 0]))
		expect((await stream.next()).value).toEqual(new Uint8Array([2, 0]))
		let delivered = false
		const pending = stream.next().finally(() => {
			delivered = true
		})
		await new Promise((resolve) => setTimeout(resolve, 5))
		expect(delivered).toBe(false)
		controller.abort()
		await expect(pending).rejects.toThrow()
		release()
	})
	it("reports a failed generator instead of flushing its partial unplayed buffer", async () => {
		async function* source() {
			yield await Promise.resolve(new Uint8Array([1, 0]))
			throw new Error("decoder failed")
		}
		await expect(bufferedPcm(source(), new AbortController().signal).next()).rejects.toThrow("decoder failed")
	})
})
