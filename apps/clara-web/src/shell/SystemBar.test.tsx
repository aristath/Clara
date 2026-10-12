// @vitest-environment jsdom
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "@/client"
import { ResourceMeter, SystemBar } from "./SystemBar"

let view: RenderResult | null = null
afterEach(() => {
	view?.unmount()
	view = null
	vi.useRealTimers()
	vi.restoreAllMocks()
})

it("shows missing readings as unavailable and leaves all LEDs off", async () => {
	view = await renderUi(<ResourceMeter label="GPU1 load" value={null} detail="RTX 3090" />)
	const meter = view.container.querySelector('[role="meter"]')!
	expect(meter.getAttribute("aria-valuetext")).toBe("Unavailable")
	expect(meter.hasAttribute("aria-valuenow")).toBe(false)
	expect(view.container.querySelectorAll('[data-lit="true"]')).toHaveLength(0)
})

it("clamps percentages and illuminates the full green/yellow/red range at capacity", async () => {
	view = await renderUi(<ResourceMeter label="RAM load" value={150} detail="Host RAM" />)
	expect(view.container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("100")
	expect(view.container.querySelectorAll('[data-lit="true"]')).toHaveLength(10)
	expect(view.container.querySelectorAll('[data-color="red"][data-lit="true"]')).toHaveLength(2)
})

it("renders all three GPU pairs, clears stale readings on failure, retries and cancels on unmount", async () => {
	vi.useFakeTimers()
	const metrics = {
		sampledAt: Date.now(),
		cpuLoadPercent: 25,
		ram: { usedBytes: 1024 ** 3, totalBytes: 2 * 1024 ** 3, loadPercent: 50 },
		gpus: [false, false, true].map((integrated, index) => ({
			id: String(index),
			name: "Test GPU",
			integrated,
			memoryKind: integrated ? ("shared" as const) : ("vram" as const),
			memory: { usedBytes: 1024 ** 3, totalBytes: 2 * 1024 ** 3, loadPercent: 50 },
			loadPercent: 80,
			loadSource: "device" as const,
		})),
	}
	const read = vi
		.spyOn(clara.system, "metrics")
		.mockResolvedValueOnce(metrics)
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValue(metrics)
	view = await renderUi(<SystemBar />)
	expect(view.container.querySelectorAll('[role="meter"]')).toHaveLength(8)
	expect(view.container.textContent).toContain("iGPU RAM")
	expect(view.container.textContent).toContain("GPU2 VRAM")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-lit="true"]')).toHaveLength(0)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-lit="true"]').length).toBeGreaterThan(0)
	view.unmount()
	view = null
	expect(read.mock.calls.at(-1)?.[0]?.aborted).toBe(true)
	await vi.advanceTimersByTimeAsync(10000)
	expect(read).toHaveBeenCalledTimes(3)
})
