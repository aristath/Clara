import { afterEach, expect, it, vi } from "vitest"
import { parseNvidiaMetrics, readSystemMetrics, utilization } from "./system-metrics"

const fixtures = vi.hoisted(() => ({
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

afterEach(() => vi.restoreAllMocks())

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
		loadSource: "visible-processes",
		memory: { loadPercent: 50 },
	})
	expect(result.gpus[2]).toMatchObject({
		integrated: true,
		memoryKind: "shared",
		loadPercent: 35,
		memory: { usedBytes: 805306368, totalBytes: 16642998272 },
	})
	expect(await readSystemMetrics()).toBe(result)
	expect(fixtures.exec).toHaveBeenCalledTimes(2)
})
