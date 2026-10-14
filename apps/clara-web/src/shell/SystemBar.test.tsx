// @vitest-environment jsdom
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "@/client"
import type { SystemMetrics } from "@clara/shared"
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
	expect(meter.getAttribute("aria-valuetext")).toBe("Retrying")
	expect(meter.hasAttribute("aria-valuenow")).toBe(false)
	expect(view.container.querySelectorAll('[data-lit="true"]')).toHaveLength(0)
})

it("clamps percentages and illuminates the full green/yellow/red range at capacity", async () => {
	view = await renderUi(<ResourceMeter label="RAM load" value={150} detail="Host RAM" />)
	expect(view.container.querySelector('[role="meter"]')?.getAttribute("aria-valuenow")).toBe("100")
	expect(view.container.querySelectorAll('[data-lit="true"]')).toHaveLength(10)
	expect(view.container.querySelectorAll('[data-color="red"][data-lit="true"]')).toHaveLength(2)
})

it("retains all readings during disconnection, marks them stale, retries and cancels on unmount", async () => {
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
	expect(view.container.querySelectorAll('[data-lit="true"]').length).toBeGreaterThan(0)
	expect(view.container.querySelectorAll('[data-status="stale"]')).toHaveLength(8)
	expect(view.container.querySelector('[aria-label="GPU2 load"]')?.getAttribute("aria-valuetext")).toContain(
		"last known; retrying",
	)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-lit="true"]').length).toBeGreaterThan(0)
	expect(view.container.querySelectorAll('[data-status="stale"]')).toHaveLength(0)
	view.unmount()
	view = null
	expect(read.mock.calls.at(-1)?.[0]?.aborted).toBe(true)
	await vi.advanceTimersByTimeAsync(10000)
	expect(read).toHaveBeenCalledTimes(3)
})

function snapshot(): SystemMetrics {
	return {
		sampledAt: Date.now(),
		cpuLoadPercent: 25,
		ram: { usedBytes: 1, totalBytes: 2, loadPercent: 50 },
		gpus: [false, false, true].map((integrated, index) => ({
			id: String(index),
			name: "Test GPU",
			integrated,
			memoryKind: integrated ? "shared" : "vram",
			memory: { usedBytes: 1, totalBytes: 2, loadPercent: 50 },
			loadPercent: 80,
			loadSource: "device",
		})),
	}
}

it("keeps a failed GPU load stale while its memory and all other readings continue, then accepts a real zero", async () => {
	vi.useFakeTimers()
	const first = snapshot(),
		partial = snapshot(),
		recovered = snapshot()
	partial.cpuLoadPercent = 60
	partial.gpus[1].loadPercent = null
	partial.gpus[1].memory.loadPercent = 65
	recovered.gpus[1].loadPercent = 0
	vi.spyOn(clara.system, "metrics")
		.mockResolvedValueOnce(first)
		.mockResolvedValueOnce(partial)
		.mockResolvedValue(recovered)
	view = await renderUi(<SystemBar />)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	const gpu = view.container.querySelector('[aria-label="GPU2 load"]')!
	expect(gpu.getAttribute("aria-valuenow")).toBe("80")
	expect(gpu.getAttribute("data-status")).toBe("stale")
	expect(view.container.querySelectorAll('[data-status="stale"]')).toHaveLength(1)
	expect(view.container.querySelector('[aria-label="GPU2 VRAM"]')?.getAttribute("aria-valuenow")).toBe("65")
	expect(view.container.querySelector('[aria-label="CPU load"]')?.getAttribute("aria-valuenow")).toBe("60")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(gpu.getAttribute("aria-valuenow")).toBe("0")
	expect(gpu.getAttribute("data-status")).toBe("live")
	expect(gpu.querySelectorAll('[data-lit="true"]')).toHaveLength(0)
})

it("retains a device that disappears from one sample without resetting its meters or other device labels", async () => {
	vi.useFakeTimers()
	const partial = snapshot()
	partial.gpus = partial.gpus.filter((gpu) => gpu.id !== "0")
	vi.spyOn(clara.system, "metrics")
		.mockResolvedValueOnce(snapshot())
		.mockResolvedValueOnce(partial)
		.mockResolvedValue(snapshot())
	view = await renderUi(<SystemBar />)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[role="meter"]')).toHaveLength(8)
	expect(view.container.querySelector('[aria-label="GPU1 load"]')?.getAttribute("data-status")).toBe("stale")
	expect(view.container.querySelector('[aria-label="GPU2 load"]')?.getAttribute("data-status")).toBe("live")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-status="stale"]')).toHaveLength(0)
})

it("keeps retrying GPU placeholders when initial discovery fails, while CPU and RAM are already live", async () => {
	vi.useFakeTimers()
	vi.spyOn(clara.system, "metrics")
		.mockResolvedValueOnce({ ...snapshot(), gpus: [] })
		.mockResolvedValue(snapshot())
	view = await renderUi(<SystemBar />)
	expect(view.container.querySelectorAll('[role="meter"]')).toHaveLength(8)
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(2)
	expect(view.container.querySelectorAll('[data-status="unavailable"]')).toHaveLength(6)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(8)
})

it("recovers after the initial request and a later timed-out request without blanking known readings", async () => {
	vi.useFakeTimers()
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController()
		setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms)
		return controller.signal
	})
	vi.spyOn(clara.system, "metrics")
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce(snapshot())
		.mockImplementationOnce(
			(signal) =>
				new Promise((_, reject) =>
					signal?.addEventListener("abort", () => reject(new Error("Request timed out")), { once: true }),
				),
		)
		.mockResolvedValue(snapshot())
	view = await renderUi(<SystemBar />)
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(0)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(8)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(7000)
	})
	expect(view.container.querySelectorAll('[data-status="stale"]')).toHaveLength(8)
	expect(view.container.querySelector('[aria-label="GPU1 load"]')?.getAttribute("aria-valuenow")).toBe("80")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(8)
})
