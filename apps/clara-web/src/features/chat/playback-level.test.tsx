// @vitest-environment jsdom
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderUi } from "@/test/render"
import { PlaybackMeter } from "./composer/PlaybackMeter"

const streams: FakeStream[] = []
class FakeStream {
	onmessage: ((event: MessageEvent<string>) => void) | null = null
	onerror: (() => void) | null = null
	close = vi.fn()
	constructor() {
		streams.push(this)
	}
	level(data: unknown) {
		this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent<string>)
	}
}
let visible = "visible"
beforeEach(() => {
	vi.useFakeTimers()
	streams.length = 0
	visible = "visible"
	vi.stubGlobal("EventSource", FakeStream)
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible })
})
afterEach(() => {
	vi.useRealTimers()
	vi.unstubAllGlobals()
	Reflect.deleteProperty(document, "visibilityState")
})
it("drops stale or disconnected readings and releases the stream when hidden or unmounted", async () => {
	const view = await renderUi(<PlaybackMeter />)
	const meter = view.container.querySelector('[role="meter"]')!
	const tick = (ms = 50) =>
		act(async () => {
			await vi.advanceTimersByTimeAsync(ms)
		})
	try {
		streams[0].level({ peak: 1, available: true })
		await tick()
		expect(view.container.querySelectorAll('[data-lit="true"]')).toHaveLength(10)
		streams[0].level({ peak: "invalid", available: true })
		await tick(2000)
		expect(meter.getAttribute("aria-valuetext")).toBe("Silent")
		streams[0].level({ peak: 1, available: true })
		await tick()
		streams[0].onerror?.()
		await tick(1000)
		expect(meter.getAttribute("aria-valuetext")).toBe("Silent")
		act(() => {
			visible = "hidden"
			document.dispatchEvent(new Event("visibilitychange"))
		})
		expect(streams[0].close).toHaveBeenCalledOnce()
		expect(vi.getTimerCount()).toBe(0)
		act(() => {
			visible = "visible"
			document.dispatchEvent(new Event("visibilitychange"))
		})
		expect(streams).toHaveLength(2)
	} finally {
		view.unmount()
	}
	expect(streams[1].close).toHaveBeenCalledOnce()
	expect(vi.getTimerCount()).toBe(0)
})
