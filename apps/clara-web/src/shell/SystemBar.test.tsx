// @vitest-environment jsdom
import { act } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "@/client"
import type { SystemMetrics } from "@clara/shared"
import { ResourceReading, SystemBar } from "./SystemBar"

let view: RenderResult | null = null
afterEach(() => {
	view?.unmount()
	view = null
	vi.useRealTimers()
	vi.restoreAllMocks()
})

it("changes Turbo only after host confirmation and keeps errors and unavailable control visible", async () => {
	vi.useFakeTimers()
	let resolveChange!: (value: NonNullable<SystemMetrics["gpuPower"]>) => void
	const power = {
		gpuId: "0000:01:00.0",
		powerLimitWatts: 275,
		normalPowerLimitWatts: 275,
		turboPowerLimitWatts: 350,
	} as const
	const metrics: SystemMetrics = {
		sampledAt: Date.now(),
		subconsciousActive: false,
		cpuLoadPercent: 0,
		cpuTemperatureCelsius: null,
		ramTemperatureCelsius: null,
		ram: { usedBytes: null, totalBytes: null, loadPercent: null },
		gpus: [
			{
				id: power.gpuId,
				name: "RTX 3090",
				integrated: false,
				memoryKind: "vram",
				memory: { usedBytes: null, totalBytes: null, loadPercent: null },
				loadPercent: 0,
				loadSource: "device",
				temperatureCelsius: 50,
			},
		],
		gpuPower: power,
	}
	const read = vi.spyOn(clara.system, "metrics").mockResolvedValue(metrics)
	const change = vi.spyOn(clara.system, "setGpuTurbo").mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				resolveChange = resolve
			}),
	)
	view = await renderUi(<SystemBar />)
	const button = view.container.querySelector<HTMLButtonElement>('[aria-label="GPU1 Turbo"]')!
	expect(button.textContent).toBe("")
	expect(button.querySelector("svg")).not.toBeNull()
	expect(button.title).toContain("275 W")
	await act(async () => {
		button.click()
		await Promise.resolve()
	})
	expect(change).toHaveBeenCalledWith(true)
	expect(button.disabled).toBe(true)
	expect(button.getAttribute("aria-pressed")).toBe("false")
	await act(async () => {
		resolveChange({ ...power, powerLimitWatts: 350 })
		await Promise.resolve()
	})
	expect(button.title).toContain("350 W")
	expect(button.getAttribute("aria-pressed")).toBe("true")
	change.mockRejectedValueOnce(new Error("unavailable"))
	await act(async () => {
		button.click()
		await Promise.resolve()
	})
	expect(change).toHaveBeenLastCalledWith(false)
	expect(button.getAttribute("aria-pressed")).toBe("true")
	expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("could not be changed")
	read.mockResolvedValue({ ...metrics, gpuPower: null })
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(button.disabled).toBe(true)
	expect(button.getAttribute("aria-pressed")).toBe("mixed")
	expect(button.title).toContain("unavailable")
})

it("shows missing readings as neutral text without inventing a zero", async () => {
	view = await renderUi(<ResourceReading label="GPU1 load" value={null} detail="RTX 3090" />)
	const reading = view.container.querySelector('[role="meter"]')!
	expect(reading.getAttribute("aria-valuetext")).toBe("Unavailable; retrying")
	expect(reading.hasAttribute("aria-valuenow")).toBe(false)
	expect(reading.hasAttribute("data-level")).toBe(false)
	expect(reading.textContent).toContain("—")
	expect(view.container.querySelector(".resource-meter-leds")).toBeNull()
})

it.each([
	[0, "low"],
	[49, "low"],
	[50, "mid"],
	[49.5, "mid"],
	[79, "mid"],
	[80, "high"],
	[94, "high"],
	[95, "critical"],
	[94.5, "critical"],
	[150, "critical"],
])("colours %s percent as %s and clamps percentages at capacity", async (value, level) => {
	view = await renderUi(<ResourceReading label="RAM load" value={value} detail="Host RAM" />)
	const reading = view.container.querySelector('[role="meter"]')!
	expect(reading.getAttribute("aria-valuenow")).toBe(String(Math.min(100, value)))
	expect(reading.getAttribute("data-level")).toBe(level)
	expect(reading.getAttribute("aria-valuetext")).toContain(level)
})

it.each([
	["cpu", 59, "low"],
	["cpu", 60, "mid"],
	["cpu", 80, "high"],
	["cpu", 95, "critical"],
	["gpu", 59, "low"],
	["gpu", 60, "mid"],
	["gpu", 75, "high"],
	["gpu", 85, "critical"],
	["ram", 49, "low"],
	["ram", 50, "mid"],
	["ram", 65, "high"],
	["ram", 80, "critical"],
	["cpu", 105, "critical"],
] as const)("colours %s temperature %s°C as %s", async (kind, value, level) => {
	view = await renderUi(<ResourceReading label="Temperature" kind={kind} value={value} detail="Sensor" />)
	const reading = view.container.querySelector('[role="meter"]')!
	expect(reading.getAttribute("data-level")).toBe(level)
	expect(reading.getAttribute("aria-valuenow")).toBe(String(value))
	expect(reading.textContent).toContain(`${value}°C`)
	expect(reading.getAttribute("title")).toContain("critical ≥")
})

it.each([NaN, Infinity, -1, 200])("rejects invalid temperature %s", async (value) => {
	view = await renderUi(<ResourceReading label="Temperature" kind="cpu" value={value} detail="Sensor" />)
	expect(view.container.querySelector('[data-status="unavailable"]')).not.toBeNull()
})

it("retains all readings during disconnection, marks them stale, retries and cancels on unmount", async () => {
	vi.useFakeTimers()
	const metrics = {
		sampledAt: Date.now(),
		subconsciousActive: false,
		cpuLoadPercent: 25,
		cpuTemperatureCelsius: 70,
		ramTemperatureCelsius: 45,
		ram: { usedBytes: 1024 ** 3, totalBytes: 2 * 1024 ** 3, loadPercent: 50 },
		gpus: [false, false, true].map((integrated, index) => ({
			id: String(index),
			name: "Test GPU",
			integrated,
			memoryKind: integrated ? ("shared" as const) : ("vram" as const),
			memory: { usedBytes: 1024 ** 3, totalBytes: 2 * 1024 ** 3, loadPercent: 50 },
			temperatureCelsius: 65,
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
	expect(view.container.querySelectorAll('[role="meter"]')).toHaveLength(13)
	expect(view.container.querySelector('[aria-label="iGPU RAM"]')).not.toBeNull()
	expect(view.container.querySelector('[aria-label="GPU2 VRAM"]')).not.toBeNull()
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.textContent).toContain("80%")
	expect(view.container.querySelectorAll('[data-status="stale"]')).toHaveLength(13)
	expect(view.container.querySelector('[aria-label="GPU2 load"]')?.getAttribute("aria-valuetext")).toContain(
		"last known; retrying",
	)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.textContent).toContain("80%")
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
		subconsciousActive: false,
		cpuLoadPercent: 25,
		cpuTemperatureCelsius: 70,
		ramTemperatureCelsius: 45,
		ram: { usedBytes: 1, totalBytes: 2, loadPercent: 50 },
		gpus: [false, false, true].map((integrated, index) => ({
			id: String(index),
			name: "Test GPU",
			integrated,
			memoryKind: integrated ? "shared" : "vram",
			memory: { usedBytes: 1, totalBytes: 2, loadPercent: 50 },
			temperatureCelsius: 65,
			loadPercent: 80,
			loadSource: "device",
		})),
	}
}

it("updates subconscious activity and shows unavailable rather than idle after a disconnect", async () => {
	vi.useFakeTimers()
	const active = { ...snapshot(), subconsciousActive: true }
	vi.spyOn(clara.system, "metrics")
		.mockResolvedValueOnce(active)
		.mockResolvedValueOnce(snapshot())
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValue(active)
	view = await renderUi(<SystemBar />)
	expect(view.container.querySelector('[aria-label="Subconscious working"]')?.getAttribute("data-state")).toBe(
		"active",
	)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelector('[aria-label="Subconscious idle"]')?.getAttribute("data-state")).toBe("idle")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(
		view.container.querySelector('[aria-label="Subconscious status unavailable"]')?.getAttribute("data-state"),
	).toBe("unknown")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelector('[aria-label="Subconscious working"]')).not.toBeNull()
})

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
	expect(gpu.textContent).toContain("0%")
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
	expect(view.container.querySelectorAll('[role="meter"]')).toHaveLength(13)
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
	expect(view.container.querySelectorAll('[role="meter"]')).toHaveLength(13)
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(4)
	expect(view.container.querySelectorAll('[data-status="unavailable"]')).toHaveLength(9)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(13)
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
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(13)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(7000)
	})
	expect(view.container.querySelectorAll('[data-status="stale"]')).toHaveLength(13)
	expect(view.container.querySelector('[aria-label="GPU1 load"]')?.getAttribute("aria-valuenow")).toBe("80")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(view.container.querySelectorAll('[data-status="live"]')).toHaveLength(13)
})

it("retains an interrupted temperature while updating other readings and recovering automatically", async () => {
	vi.useFakeTimers()
	const partial = snapshot()
	partial.cpuTemperatureCelsius = null
	partial.gpus[0].temperatureCelsius = null
	partial.ramTemperatureCelsius = 55
	vi.spyOn(clara.system, "metrics")
		.mockResolvedValueOnce(snapshot())
		.mockResolvedValueOnce(partial)
		.mockResolvedValue(snapshot())
	view = await renderUi(<SystemBar />)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	const cpu = view.container.querySelector('[aria-label="CPU temperature"]')!
	expect(cpu.getAttribute("data-status")).toBe("stale")
	expect(cpu.textContent).toContain("~70°C")
	expect(cpu.getAttribute("title")).toContain("Last received")
	expect(view.container.querySelector('[aria-label="GPU1 temperature"]')?.getAttribute("data-status")).toBe("stale")
	expect(view.container.querySelector('[aria-label="RAM temperature"]')?.textContent).toContain("55°C")
	await act(async () => {
		await vi.advanceTimersByTimeAsync(2000)
	})
	expect(cpu.getAttribute("data-status")).toBe("live")
	expect(cpu.textContent).toContain("70°C")
	expect(cpu.textContent).not.toContain("~")
})
