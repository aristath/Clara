import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { openInputMeter, shutdownInputMeter, subscribeInputMeter } from "./input-meter"

function pcm(...samples: number[]) {
	const bytes = Buffer.alloc(samples.length * 2)
	samples.forEach((sample, index) => bytes.writeInt16LE(sample, index * 2))
	return bytes
}
beforeEach(() => vi.useFakeTimers())
afterEach(() => {
	shutdownInputMeter()
	vi.useRealTimers()
})

it("measures split signed PCM samples and exposes only the owner's numeric peak", () => {
	const ari = vi.fn(),
		other = vi.fn()
	const off = subscribeInputMeter("ari", ari)
	const offOther = subscribeInputMeter("other", other)
	const capture = openInputMeter("ari")
	const bytes = pcm(2048, -16384, -32768)
	capture.write(bytes.subarray(0, 1))
	capture.write(bytes.subarray(1, 4))
	capture.write(bytes.subarray(4))
	vi.advanceTimersByTime(50)
	expect(ari).toHaveBeenLastCalledWith({ peak: 1, available: true })
	expect(other).toHaveBeenLastCalledWith({ peak: 0, available: false })
	vi.advanceTimersByTime(50)
	expect(ari).toHaveBeenLastCalledWith({ peak: 0, available: true })
	capture.close()
	capture.write(bytes)
	expect(ari).toHaveBeenLastCalledWith({ peak: 0, available: false })
	off()
	offOther()
	expect(vi.getTimerCount()).toBe(0)
})

it("preserves an active capture across closing and reopening the meter without another recorder", () => {
	const capture = openInputMeter("ari")
	const first = vi.fn()
	const off = subscribeInputMeter("ari", first)
	capture.write(pcm(-8192))
	vi.advanceTimersByTime(50)
	expect(first).toHaveBeenLastCalledWith({ peak: 0.25, available: true })
	off()
	off()
	expect(vi.getTimerCount()).toBe(0)
	capture.write(pcm(-32768))
	capture.write(pcm(8192))
	const second = vi.fn()
	const offSecond = subscribeInputMeter("ari", second)
	expect(second).toHaveBeenLastCalledWith({ peak: 0.25, available: true })
	capture.write(pcm(16384))
	vi.advanceTimersByTime(50)
	expect(second).toHaveBeenLastCalledWith({ peak: 0.5, available: true })
	offSecond()
	capture.close()
})

it("closes clients and clears timers on shutdown", () => {
	const close = vi.fn()
	const capture = openInputMeter("ari")
	subscribeInputMeter("ari", vi.fn(), close)
	shutdownInputMeter()
	shutdownInputMeter()
	capture.close()
	expect(close).toHaveBeenCalledOnce()
	expect(vi.getTimerCount()).toBe(0)
})
