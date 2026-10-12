import { afterEach, expect, it, vi } from "vitest"
import { parseIntelSnapshot, parseNvidiaMetrics, readSystemMetrics, utilization } from "./system-metrics"

const fixtures = vi.hoisted(() => ({
	hostSnapshot: vi.fn<() => unknown>(() => null),
	exec: vi.fn((command: string) =>
		Promise.resolve({
			stdout:
				command === "nvidia-smi"
					? "00000000:01:00.0, RTX 3090, 12288, 24576, 88"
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
vi.mock("node:os", () => ({ cpus: fixtures.cpu, totalmem: () => 32 * 1024 ** 3, freemem: () => 1 }))
vi.mock("node:fs/promises", () => ({
	readdir: () => Promise.resolve(["card0", "card1", "card2", "card0-DP-1", "renderD128"]),
	realpath: (path: string) =>
		Promise.resolve(
			`/devices/${path.includes("card0") ? "0000:0e:00.0" : path.includes("card1") ? "0000:10:00.0" : "0000:01:00.0"}`,
		),
	readFile: async (path: string) => {
		await Promise.resolve()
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
	fixtures.hostSnapshot.mockReset().mockReturnValue(null)
	vi.restoreAllMocks()
})

it("normalizes NVIDIA device identities, converts MiB to bytes, and preserves missing counters", () => {
	const rows = parseNvidiaMetrics(
		"00000000:01:00.0, NVIDIA GeForce RTX 3090, 12288, 24576, 88\n00000000:02:00.0, NVIDIA GPU, [N/A], 24576, [N/A]\n",
	)
	expect(rows).toHaveLength(2)
	expect(rows[0]).toMatchObject({
		id: "0000:01:00.0",
		loadPercent: 88,
		integrated: false,
		memory: { usedBytes: 12288 * 1024 ** 2, loadPercent: 50 },
	})
	expect(rows[1]).toMatchObject({
		loadPercent: null,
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

it("rejects stale, failed, malformed, and partial-process Intel measurements", () => {
	const device = { id: "0000:0e:00.0", usedBytes: 100, totalBytes: 200, loadPercent: 50, loadSource: "device" }
	expect(() => parseIntelSnapshot({ sampledAt: 1000, devices: [device] }, 10_000)).toThrow("stale")
	expect(() => parseIntelSnapshot({ sampledAt: 20_000, devices: [device] }, 10_000)).toThrow("stale")
	expect(() => parseIntelSnapshot({ sampledAt: 10_000, devices: [], error: "permission denied" }, 10_000)).toThrow(
		"permission denied",
	)
	expect(() =>
		parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, loadSource: "visible-processes" }] }, 10_000),
	).toThrow("device-wide")
	expect(() =>
		parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, loadPercent: 101 }] }, 10_000),
	).toThrow()
	expect(() => parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, usedBytes: -1 }] }, 10_000)).toThrow()
	expect(() => parseIntelSnapshot({ sampledAt: 10_000, devices: [{ ...device, id: "card0" }] }, 10_000)).toThrow(
		"identity",
	)
	expect(() => parseIntelSnapshot({ sampledAt: 10_000, devices: [{}] }, 10_000)).toThrow()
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
