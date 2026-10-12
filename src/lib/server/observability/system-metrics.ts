import { execFile } from "node:child_process"
import { readFile, readdir, realpath } from "node:fs/promises"
import { cpus, freemem, totalmem } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { SystemGpuMetric, SystemMemoryMetric, SystemMetrics } from "@clara/shared"
import { appRoot } from "$lib/server/core/app-root"

const exec = promisify(execFile)
let previousCpu = cpuTimes()
let cached: SystemMetrics | null = null
let pending: Promise<SystemMetrics> | null = null

function cpuTimes() {
	return cpus().reduce(
		(sum, cpu) => ({
			idle: sum.idle + cpu.times.idle,
			total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0),
		}),
		{ idle: 0, total: 0 },
	)
}

export function utilization(used: number | null, total: number | null): number | null {
	return used !== null && total !== null && Number.isFinite(used) && Number.isFinite(total) && total > 0
		? Math.max(0, Math.min(100, (used / total) * 100))
		: null
}

function memory(usedBytes: number | null, totalBytes: number | null): SystemMemoryMetric {
	return { usedBytes, totalBytes, loadPercent: utilization(usedBytes, totalBytes) }
}

async function readText(path: string): Promise<string | null> {
	return readFile(path, "utf8").then(
		(value) => value.trim(),
		() => null,
	)
}

async function readNumber(path: string): Promise<number | null> {
	const text = await readText(path)
	return text !== null && text !== "" && Number.isFinite(Number(text)) ? Number(text) : null
}

function percent(value: number | null): number | null {
	return value !== null && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
}

export function parseNvidiaMetrics(csv: string): SystemGpuMetric[] {
	return csv.split("\n").flatMap((line) => {
		const [bus, name, used, total, load] = line.split(",").map((value) => value.trim())
		if (!bus || !name) return []
		const number = (value: string | undefined) => (value && Number.isFinite(Number(value)) ? Number(value) : null)
		const usedMiB = number(used)
		const totalMiB = number(total)
		const loadPercent = percent(number(load))
		return [
			{
				id: bus.toLowerCase().replace(/^00000000:/, "0000:"),
				name,
				integrated: false,
				memoryKind: "vram" as const,
				memory: memory(
					usedMiB === null ? null : usedMiB * 1024 ** 2,
					totalMiB === null ? null : totalMiB * 1024 ** 2,
				),
				loadPercent,
				loadSource: loadPercent === null ? null : ("device" as const),
			},
		]
	})
}

async function nvidiaMetrics(): Promise<SystemGpuMetric[]> {
	try {
		const { stdout } = await exec(
			"nvidia-smi",
			["--query-gpu=pci.bus_id,name,memory.used,memory.total,utilization.gpu", "--format=csv,noheader,nounits"],
			{ timeout: 1500, maxBuffer: 64 * 1024 },
		)
		return parseNvidiaMetrics(stdout)
	} catch {
		return []
	}
}

interface IntelMetric {
	id: string
	usedBytes: number | null
	totalBytes: number | null
	loadPercent: number | null
	loadSource?: "device" | "visible-processes" | null
}

async function intelMetrics(): Promise<IntelMetric[]> {
	try {
		const { stdout } = await exec("python3", [join(appRoot(), "scripts/clara-intel-metrics.py")], {
			timeout: 1500,
			maxBuffer: 64 * 1024,
		})
		return JSON.parse(stdout) as IntelMetric[]
	} catch {
		return []
	}
}

async function readGpus(): Promise<SystemGpuMetric[]> {
	const cards = (await readdir("/sys/class/drm").catch(() => [])).filter((name) => /^card\d+$/.test(name))
	const vendors = await Promise.all(cards.map((card) => readText(`/sys/class/drm/${card}/device/vendor`)))
	const [nvidia, intel] = await Promise.all([nvidiaMetrics(), vendors.includes("0x8086") ? intelMetrics() : []])
	const others = await Promise.all(
		cards.map(async (card, index): Promise<SystemGpuMetric | null> => {
			const path = `/sys/class/drm/${card}/device`
			const id = await realpath(path).then(
				(path) => path.split("/").at(-1)!,
				() => card,
			)
			if (nvidia.some((gpu) => gpu.id === id)) return null
			const vendor = vendors[index]
			const [vramUsed, vramTotal, gttUsed, gttTotal, busy] = await Promise.all([
				readNumber(`${path}/mem_info_vram_used`),
				readNumber(`${path}/mem_info_vram_total`),
				readNumber(`${path}/mem_info_gtt_used`),
				readNumber(`${path}/mem_info_gtt_total`),
				readNumber(`${path}/gpu_busy_percent`),
			])
			const intelMetric = intel.find((gpu) => gpu.id === id)
			// AMD APUs expose a small reserved VRAM aperture plus shared GTT memory.
			const integrated =
				vendor === "0x1002"
					? vramTotal !== null && vramTotal <= 1024 ** 3
					: vendor === "0x8086" && intelMetric !== undefined && !intelMetric.totalBytes
			const loadPercent = percent(intelMetric?.loadPercent ?? busy)
			return {
				id,
				name:
					vendor === "0x10de"
						? "NVIDIA GPU"
						: vendor === "0x8086"
							? "Intel GPU"
							: vendor === "0x1002"
								? "AMD GPU"
								: "GPU",
				integrated,
				memoryKind: integrated ? "shared" : "vram",
				memory:
					integrated && gttTotal !== null
						? memory(
								vramUsed !== null && gttUsed !== null ? vramUsed + gttUsed : null,
								(vramTotal ?? 0) + gttTotal,
							)
						: memory(intelMetric?.usedBytes ?? vramUsed, intelMetric?.totalBytes ?? vramTotal),
				loadPercent,
				loadSource: loadPercent === null ? null : (intelMetric?.loadSource ?? "device"),
			}
		}),
	)
	return [...nvidia, ...others.filter((gpu): gpu is SystemGpuMetric => gpu !== null)].sort(
		(a, b) => Number(a.integrated) - Number(b.integrated) || a.id.localeCompare(b.id),
	)
}

async function sample(): Promise<SystemMetrics> {
	const [gpus, meminfo] = await Promise.all([readGpus(), readText("/proc/meminfo")])
	const current = cpuTimes()
	const elapsed = current.total - previousCpu.total
	const cpuLoadPercent = elapsed > 0 ? utilization(elapsed - (current.idle - previousCpu.idle), elapsed) : null
	previousCpu = current
	const total = totalmem()
	const availableKiB = meminfo?.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1]
	const available = availableKiB === undefined ? freemem() : Number(availableKiB) * 1024
	return { sampledAt: Date.now(), cpuLoadPercent, ram: memory(total - available, total), gpus }
}

/** Coalesce all browsers into a single bounded host sample per interval. */
export function readSystemMetrics(): Promise<SystemMetrics> {
	if (cached && Date.now() - cached.sampledAt < 1500) return Promise.resolve(cached)
	pending ??= sample()
		.then((result) => {
			cached = result
			return result
		})
		.finally(() => {
			pending = null
		})
	return pending
}
