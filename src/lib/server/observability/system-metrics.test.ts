import { afterEach, expect, it, vi } from "vitest"
import { parseIntelSnapshot, parseNvidiaMetrics, readSystemMetrics, utilization } from "./system-metrics"

const fixtures = vi.hoisted(() => ({
	hostSnapshot: vi.fn<() => unknown>(() => null),
	exec: vi.fn((command: string) =>
		Promise.resolve({
			stdout:
				command === "nvidia-smi"
					? "00000000:01:00.0, RTX 3090, 12288, 24576, 88, 47"
					: JSON.stringify([
							{
								id: "0000:0e:00.0",
								usedBytes: 12 * 1024 ** 3,
								totalBytes: 24 * 1024 ** 3,
								loadPercent: 10,
								loadSource: "visible-processes",
							},
						]),
		}),
	),
	blockedPaths: new Set<string>(),
	sensors: new Map<string, string>([
		["/sys/class/hwmon/hwmon0/name", "k10temp"],
		["/sys/class/hwmon/hwmon0/temp1_input", "70125"],
		["/sys/class/hwmon/hwmon0/temp3_input", "68000"],
		["/sys/class/hwmon/hwmon1/name", "spd5118"],
		["/sys/class/hwmon/hwmon1/temp1_input", "55250"],
		["/sys/class/hwmon/hwmon2/name", "spd5118"],
		["/sys/class/hwmon/hwmon2/temp1_input", "51000"],
		["/sys/class/hwmon/hwmon3/name", "nvme"],
		["/sys/class/hwmon/hwmon3/temp1_input", "100000"],
		["/sys/class/drm/card1/device/hwmon/hwmon4/temp1_input", "62000"],
	]),
	totalMemory: vi.fn(() => 32 * 1024 ** 3),
	cpu: vi.fn(() => [{ times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 } }]),
}))
vi.mock("node:child_process", () => ({
	execFile: Object.assign(
		() => {
			throw new Error("Use the promisified stub")
		},
		{ [Symbol.for("nodejs.util.promisify.custom")]: fixtures.exec },
	),
}))
vi.mock("node:os", () => ({ cpus: fixtures.cpu, totalmem: fixtures.totalMemory, freemem: () => 1 }))
vi.mock("node:fs/promises", () => ({
	readdir: (path: string) =>
		Promise.resolve(
			path === "/sys/class/drm"
				? ["card0", "card1", "card2", "card0-DP-1", "renderD128"]
				: path === "/sys/class/hwmon"
					? ["hwmon0", "hwmon1", "hwmon2", "hwmon3"]
					: path === "/sys/class/drm/card1/device/hwmon"
						? ["hwmon4"]
						: path.startsWith("/sys/class/hwmon/")
							? ["temp1_input", "temp3_input", "temp1_max"]
							: [],
		),
	realpath: (path: string) =>
		Promise.resolve(
			`/devices/${path.includes("card0") ? "0000:0e:00.0" : path.includes("card1") ? "0000:10:00.0" : "0000:01:00.0"}`,
		),
	readFile: async (path: string) => {
		await Promise.resolve()
		if (fixtures.blockedPaths.has(path))
			return new Promise<string>(() => {
				/* Simulate a stalled driver read. */
			})
		if (fixtures.sensors.has(path)) return fixtures.sensors.get(path)!
		if (path === "/run/host/run/clara/gpu-metrics.json")
			return JSON.stringify(
				fixtures.hostSnapshot() ?? {
					sampledAt: Date.now(),
					devices: [
						{
							id: "0000:0e:00.0",
							usedBytes: 12 * 1024 ** 3,
							totalBytes: 24 * 1024 ** 3,
							loadPercent: 10,
							loadSource: "device",
						},
					],
				},
			)
		if (path === "/proc/meminfo") return "MemAvailable: 16777216 kB\n"
		if (path.endsWith("/vendor"))
			return path.includes("card0") ? "0x8086" : path.includes("card1") ? "0x1002" : "0x10de"
		if (!path.includes("card1")) throw new Error("unsupported counter")
		if (path.endsWith("mem_info_vram_used")) return "268435456"
		if (path.endsWith("mem_info_vram_total")) return "536870912"
		if (path.endsWith("mem_info_gtt_used")) return "536870912"
		if (path.endsWith("mem_info_gtt_total")) return "16106127360"
		if (path.endsWith("gpu_busy_percent")) return "35"
		throw new Error("missing")
	},
}))

afterEach(() => {
	fixtures.exec.mockClear()
	fixtures.hostSnapshot.mockReset().mockReturnValue(null)
	fixtures.blockedPaths.clear()
	vi.restoreAllMocks()
	vi.useRealTimers()
})

it("reports admitted subconscious inference without exposing private session data", async () => {
	vi.resetModules()
	const { trackSubconciousInference } = await import("../integrations/subconcious-activity")
	const { readSystemMetrics: read } = await import("./system-metrics")
	let now = Date.now() + 10000
	vi.spyOn(Date, "now").mockImplementation(() => now)
	const release = trackSubconciousInference()
	try {
		expect((await read()).subconsciousActive).toBe(true)
	} finally {
		release()
	}
	now += 2000
	expect((await read()).subconsciousActive).toBe(false)
})

it("normalizes NVIDIA device identities, converts MiB to bytes, and preserves missing counters", () => {
	const rows = parseNvidiaMetrics(
		"00000000:01:00.0, NVIDIA GeForce RTX 3090, 12288, 24576, 88, 47\n00000000:02:00.0, NVIDIA GPU, [N/A], 24576, [N/A], [N/A]\n",
	)
	expect(rows).toHaveLength(2)
	expect(rows[0]).toMatchObject({
		id: "0000:01:00.0",
		loadPercent: 88,
		temperatureCelsius: 47,
		integrated: false,
		memory: { usedBytes: 12288 * 1024 ** 2, loadPercent: 50 },
	})
	expect(rows[1]).toMatchObject({
		loadPercent: null,
		temperatureCelsius: null,
		loadSource: null,
		memory: { usedBytes: null, loadPercent: null },
	})
})

it("never invents percentages for absent or invalid capacity", () => {
	expect(utilization(null, 100)).toBeNull()
	expect(utilization(1, 0)).toBeNull()
	expect(utilization(1, NaN)).toBeNull()
	expect(utilization(0, 100)).toBe(0)
	expect(utilization(200, 100)).toBe(100)
})

it("samples all three GPUs and host CPU/RAM, deduplicates NVIDIA, and coalesces concurrent requests", async () => {
	fixtures.cpu.mockReturnValue([{ times: { user: 200, nice: 0, sys: 200, idle: 1000, irq: 0 } }])
	const first = readSystemMetrics()
	expect(readSystemMetrics()).toBe(first)
	const result = await first
	expect(result.cpuLoadPercent).toBe(50)
	expect(result.cpuTemperatureCelsius).toBe(70.125)
	expect(result.ramTemperatureCelsius).toBe(55.25)
	expect(result.ram.loadPercent).toBe(50)
	expect(result.gpus.map((gpu) => gpu.id)).toEqual(["0000:01:00.0", "0000:0e:00.0", "0000:10:00.0"])
	expect(result.gpus[1]).toMatchObject({
		loadPercent: 10,
		loadSource: "device",
		memory: { loadPercent: 50 },
	})
	expect(result.gpus[2]).toMatchObject({
		integrated: true,
		memoryKind: "shared",
		loadPercent: 35,
		temperatureCelsius: 62,
		memory: { usedBytes: 805306368, totalBytes: 16642998272 },
	})
	expect(await readSystemMetrics()).toBe(result)
	expect(fixtures.exec).toHaveBeenCalledTimes(1)
})

it("accepts fresh device telemetry including idle zero and preserves missing counters", () => {
	const snapshot = {
		sampledAt: 10_000,
		devices: [{ id: "0000:0e:00.0", usedBytes: 100, totalBytes: 200, loadPercent: 0, loadSource: "device" }],
	}
	expect(parseIntelSnapshot(snapshot, 10_500)[0]).toMatchObject({
		loadPercent: 0,
		loadSource: "device",
		loadError: null,
	})
	expect(
		parseIntelSnapshot(
			{
				...snapshot,
				devices: [
					{ ...snapshot.devices[0], loadPercent: null, loadSource: null, loadError: "permission denied" },
				],
			},
			10_500,
		)[0],
	).toMatchObject({ loadPercent: null, loadError: "permission denied" })
})

it("rejects stale and globally failed snapshots while isolating invalid Intel devices and counters", () => {
	const device = { id: "0000:0e:00.0", usedBytes: 100, totalBytes: 200, loadPercent: 50, loadSource: "device" }
	expect(() => parseIntelSnapshot({ sampledAt: 1000, devices: [device] }, 10_000)).toThrow("stale")
	expect(() => parseIntelSnapshot({ sampledAt: 20_000, devices: [device] }, 10_000)).toThrow("stale")
	expect(() => parseIntelSnapshot({ sampledAt: 10_000, devices: [], error: "permission denied" }, 10_000)).toThrow(
		"permission denied",
	)
	expect(
		parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, loadSource: "visible-processes" }] }, 10_000)[0],
	).toMatchObject({ loadPercent: null, usedBytes: 100 })
	expect(
		parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, loadPercent: 101 }] }, 10_000)[0],
	).toMatchObject({ loadPercent: null, usedBytes: 100 })
	expect(parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, usedBytes: -1 }] }, 10_000)[0]).toMatchObject(
		{ usedBytes: null, loadPercent: 50 },
	)
	expect(
		parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, id: "card0" }, {}, device] }, 10_000),
	).toEqual([expect.objectContaining({ id: device.id, loadPercent: 50 })])
})

it("keeps fresh VRAM but reports unavailable load when the host sample is stale", async () => {
	fixtures.hostSnapshot.mockReturnValue({ sampledAt: 0, devices: [] })
	vi.resetModules()
	const { readSystemMetrics } = await import("./system-metrics")
	const result = await readSystemMetrics()
	expect(result.gpus.find((gpu) => gpu.id === "0000:0e:00.0")).toMatchObject({
		loadPercent: null,
		loadSource: null,
		loadError: "Intel telemetry sample is stale",
		memory: { loadPercent: 50 },
	})
})

it("isolates a stalled device counter while retaining fresh memory and other devices, then retries", async () => {
	vi.useFakeTimers()
	vi.resetModules()
	const { readSystemMetrics: read } = await import("./system-metrics")
	fixtures.blockedPaths.add("/sys/class/drm/card1/device/gpu_busy_percent")
	const reading = read()
	await vi.advanceTimersByTimeAsync(1000)
	const result = await reading
	expect(result.gpus.find((gpu) => gpu.id === "0000:10:00.0")?.loadPercent).toBeNull()
	expect(result.gpus.find((gpu) => gpu.id === "0000:10:00.0")?.memory.loadPercent).toBeGreaterThan(0)
	expect(result.gpus.find((gpu) => gpu.id === "0000:01:00.0")?.loadPercent).toBe(88)
	expect(result.gpus.find((gpu) => gpu.id === "0000:0e:00.0")?.loadPercent).toBe(10)
	expect(result.ram.loadPercent).toBe(50)
	fixtures.blockedPaths.clear()
	await vi.advanceTimersByTimeAsync(2000)
	expect((await read()).gpus.find((gpu) => gpu.id === "0000:10:00.0")?.loadPercent).toBe(35)
})

it("isolates a permanently hanging NVIDIA command and releases the shared sample for retries", async () => {
	vi.useFakeTimers()
	vi.resetModules()
	const { readSystemMetrics: read } = await import("./system-metrics")
	fixtures.exec.mockImplementationOnce(
		() =>
			new Promise(() => {
				/* Simulate a process that never returns. */
			}),
	)
	const reading = read()
	expect(read()).toBe(reading)
	await vi.advanceTimersByTimeAsync(2100)
	const result = await reading
	expect(result.gpus.find((gpu) => gpu.id === "0000:01:00.0")?.loadPercent).toBeNull()
	expect(result.gpus.find((gpu) => gpu.id === "0000:0e:00.0")?.loadPercent).toBe(10)
	expect(result.gpus.find((gpu) => gpu.id === "0000:10:00.0")?.loadPercent).toBe(35)
	expect(result.ram.loadPercent).toBe(50)
	await vi.advanceTimersByTimeAsync(2000)
	expect((await read()).gpus.find((gpu) => gpu.id === "0000:01:00.0")?.loadPercent).toBe(88)
})

it("keeps GPU readings when RAM or CPU sampling fails and recovers the failed sources", async () => {
	vi.resetModules()
	const { readSystemMetrics: read } = await import("./system-metrics")
	fixtures.totalMemory.mockImplementationOnce(() => {
		throw new Error("RAM read failed")
	})
	fixtures.cpu.mockImplementationOnce(() => {
		throw new Error("CPU read failed")
	})
	const result = await read()
	expect(result.cpuLoadPercent).toBeNull()
	expect(result.ram.loadPercent).toBeNull()
	expect(result.gpus.map((gpu) => gpu.loadPercent)).toEqual([88, 10, 35])
	vi.useFakeTimers()
	await vi.advanceTimersByTimeAsync(2000)
	expect((await read()).ram.loadPercent).toBe(50)
})

it("keeps healthy Intel devices and a healthy load when another device or memory field is malformed", () => {
	const good = { id: "0000:0e:00.0", usedBytes: 100, totalBytes: 200, loadPercent: 80, loadSource: "device" }
	const result = parseIntelSnapshot(
		{
			sampledAt: 10_000,
			devices: [
				null,
				{ id: "invalid" },
				{ ...good, usedBytes: "invalid" },
				{ ...good, id: "0000:0f:00.0", loadPercent: 0 },
			],
		},
		10_000,
	)
	expect(result).toHaveLength(2)
	expect(result[0]).toMatchObject({ loadPercent: 80, usedBytes: null, totalBytes: 200 })
	expect(result[1]).toMatchObject({ loadPercent: 0, loadSource: "device" })
})

it("does not turn missing, invalid or implausible NVIDIA temperatures into zero", () => {
	for (const temp of ["", "[N/A]", "NaN", "-2", "151"]) {
		expect(parseNvidiaMetrics(`00000000:01:00.0, GPU, 100, 200, 50, ${temp}`)[0]).toMatchObject({
			temperatureCelsius: null,
			loadPercent: 50,
		})
	}
	expect(parseNvidiaMetrics("00000000:01:00.0, GPU, 100, 200, 0, 0")[0].temperatureCelsius).toBe(0)
})

it("isolates a stalled CPU temperature sensor from healthy temperatures and utilization, then recovers", async () => {
	vi.useFakeTimers()
	vi.resetModules()
	const { readSystemMetrics: read } = await import("./system-metrics")
	fixtures.blockedPaths.add("/sys/class/hwmon/hwmon0/temp1_input")
	const reading = read()
	await vi.advanceTimersByTimeAsync(1000)
	const result = await reading
	expect(result.cpuTemperatureCelsius).toBe(68)
	expect(result.ramTemperatureCelsius).toBe(55.25)
	expect(result.gpus[0]).toMatchObject({ loadPercent: 88, temperatureCelsius: 47 })
	expect(result.ram.loadPercent).toBe(50)
	fixtures.blockedPaths.clear()
	await vi.advanceTimersByTimeAsync(2000)
	expect((await read()).cpuTemperatureCelsius).toBe(70.125)
})

it("reports absent CPU, RAM and GPU sensors as null while preserving usage", async () => {
	vi.resetModules()
	const { readSystemMetrics: read } = await import("./system-metrics")
	const original = new Map(fixtures.sensors)
	try {
		fixtures.sensors.clear()
		const result = await read()
		expect(result.cpuTemperatureCelsius).toBeNull()
		expect(result.ramTemperatureCelsius).toBeNull()
		expect(result.gpus[2].temperatureCelsius).toBeNull()
		expect(result.gpus[2].loadPercent).toBe(35)
	} finally {
		for (const [path, value] of original) fixtures.sensors.set(path, value)
	}
})
