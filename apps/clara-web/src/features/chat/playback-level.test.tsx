// @vitest-environment jsdom
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderUi } from "@/test/render"
import { PlaybackMeter } from "./composer/PlaybackMeter"
import { InputMeter } from "./composer/InputMeter"

vi.mock("@/live-client", () => ({
	live: {
		subscribeLevel: (channel: string, callback: (value: unknown) => void) => {
			const stream = new FakeStream(channel === "input" ? "/api/audio/input-level" : "/api/audio/level")
			stream.onmessage = (event) => callback(JSON.parse(event.data))
			return stream.close
		},
	},
}))
const streams: FakeStream[] = []
class FakeStream {
	onmessage: ((event: MessageEvent<string>) => void) | null = null
	onerror: (() => void) | null = null
	close = vi.fn()
	constructor(readonly url: string) {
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

	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible })
})
it("keeps input and output readings independent and closes both subscriptions", async () => {
	const view = await renderUi(
		<>
			<PlaybackMeter />
			<InputMeter />
		</>,
	)
	try {
		const input = view.container.querySelector('[data-direction="input"]')!
		const output = view.container.querySelector('[data-direction="output"]')!
		expect(streams.map((stream) => stream.url)).toEqual(["/api/audio/level", "/api/audio/input-level"])
		streams[1].level({ peak: 0.5, available: true })
		await act(async () => {
			await vi.advanceTimersByTimeAsync(50)
		})
		expect(input.getAttribute("aria-valuenow")).toBe("-6")
		expect(output.getAttribute("aria-valuetext")).toBe("Silent")
		streams[0].level({ peak: 1, available: true })
		streams[1].level({ peak: 0, available: false })
		await act(async () => {
			await vi.advanceTimersByTimeAsync(900)
		})
		expect(input.getAttribute("aria-valuetext")).toBe("Silent")
		expect(input.getAttribute("title")).toBe("Microphone inactive")
		expect(output.getAttribute("aria-valuetext")).not.toBe("Silent")
	} finally {
		view.unmount()
	}
	for (const stream of streams) expect(stream.close).toHaveBeenCalledOnce()
	expect(vi.getTimerCount()).toBe(0)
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
		await tick(2500)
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
