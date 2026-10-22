import { execFile } from "node:child_process"
import { readFile, readdir, realpath } from "node:fs/promises"
import { cpus, freemem, totalmem } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import type { SystemGpuMetric, SystemMemoryMetric, SystemMetrics } from "@clara/shared"
import { appRoot } from "$lib/server/core/app-root"
import { subconciousActive } from "../integrations/subconcious-admission"

const exec = promisify(execFile)
let previousCpu = cpuTimes()
let cached: SystemMetrics | null = null
let pending: Promise<SystemMetrics> | null = null

function cpuTimes() {
	try {
		return cpus().reduce(
			(sum, cpu) => ({
				idle: sum.idle + cpu.times.idle,
				total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0),
			}),
			{ idle: 0, total: 0 },
		)
	} catch {
		return null
	}
}

/** A failed or stalled source yields missing readings, without blocking its neighbours. */
async function collect<T>(read: () => Promise<T> | T, fallback: T, timeoutMs = 2000): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			Promise.resolve()
				.then(read)
				.catch(() => fallback),
			new Promise<T>((resolve) => {
				timer = setTimeout(() => resolve(fallback), timeoutMs)
			}),
		])
	} finally {
		clearTimeout(timer)
	}
}

export function utilization(used: number | null, total: number | null): number | null {
	return used !== null && total !== null && Number.isFinite(used) && used >= 0 && Number.isFinite(total) && total > 0
		? Math.max(0, Math.min(100, (used / total) * 100))
		: null
}

function memory(usedBytes: number | null, totalBytes: number | null): SystemMemoryMetric {
	return { usedBytes, totalBytes, loadPercent: utilization(usedBytes, totalBytes) }
}

async function readText(path: string): Promise<string | null> {
	return collect(
		() => readFile(path, { encoding: "utf8", signal: AbortSignal.timeout(750) }).then((value) => value.trim()),
		null,
		750,
	)
}

async function readNumber(path: string): Promise<number | null> {
	const text = await readText(path)
	return text !== null && text !== "" && Number.isFinite(Number(text)) ? Number(text) : null
}

function percent(value: number | null): number | null {
	return value !== null && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null
}

function temperature(value: number | null): number | null {
	return value !== null && Number.isFinite(value) && value >= 0 && value <= 150 ? value : null
}

function hottest(values: (number | null)[]): number | null {
	const measured = values.filter((value): value is number => value !== null)
	return measured.length ? Math.max(...measured) : null
}

async function sensorTemperature(path: string): Promise<number | null> {
	const value = await readNumber(path)
	return temperature(value === null ? null : value / 1000)
}

async function hostTemperatures() {
	const root = "/sys/class/hwmon"
	const names = await collect(() => readdir(root), [], 750)
	const readings = await Promise.all(
		names.map(async (entry) => {
			const path = `${root}/${entry}`
			const driver = await readText(`${path}/name`)
			const kind = /^(k10temp|coretemp|zenpower|cpu_thermal)$/.test(driver ?? "")
				? "cpu"
				: /^(spd5118|jc42)$/.test(driver ?? "")
					? "ram"
					: null
			if (!kind) return null
			const sensors = (await collect(() => readdir(path), [], 750)).filter((name) => /^temp\d+_input$/.test(name))
			return {
				kind,
				value: hottest(await Promise.all(sensors.map((sensor) => sensorTemperature(`${path}/${sensor}`)))),
			}
		}),
	)
	return {
		cpuTemperatureCelsius: hottest(
			readings.filter((reading) => reading?.kind === "cpu").map((reading) => reading!.value),
		),
		ramTemperatureCelsius: hottest(
			readings.filter((reading) => reading?.kind === "ram").map((reading) => reading!.value),
		),
	}
}

async function gpuTemperature(path: string): Promise<number | null> {
	const monitors = await collect(() => readdir(`${path}/hwmon`), [], 750)
	// temp1 is the GPU edge/core sensor; do not mix junction or VRAM temperatures into it.
	return hottest(
		await Promise.all(monitors.map((monitor) => sensorTemperature(`${path}/hwmon/${monitor}/temp1_input`))),
	)
}

export function parseNvidiaMetrics(csv: string): SystemGpuMetric[] {
	return csv.split("\n").flatMap((line) => {
		const [bus, name, used, total, load, temp] = line.split(",").map((value) => value.trim())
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
				temperatureCelsius: temperature(number(temp)),
				loadSource: loadPercent === null ? null : ("device" as const),
			},
		]
	})
}

async function nvidiaMetrics(): Promise<SystemGpuMetric[]> {
	try {
		const { stdout } = await exec(
			"nvidia-smi",
			[
				"--query-gpu=pci.bus_id,name,memory.used,memory.total,utilization.gpu,temperature.gpu",
				"--format=csv,noheader,nounits",
			],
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
	loadError?: string | null
}

/** Validate the snapshot clock, then isolate failures to their device or counter. */
export function parseIntelSnapshot(value: unknown, now = Date.now()): IntelMetric[] {
	if (!value || typeof value !== "object") throw new Error("Invalid Intel telemetry file")
	const snapshot = value as { sampledAt?: unknown; devices?: unknown; error?: unknown }
	if (typeof snapshot.sampledAt !== "number" || !Number.isFinite(snapshot.sampledAt))
		throw new Error("Invalid Intel telemetry timestamp")
	if (now - snapshot.sampledAt > 6000 || snapshot.sampledAt > now + 2000)
		throw new Error("Intel telemetry sample is stale")
	if (snapshot.error)
		throw new Error(typeof snapshot.error === "string" ? snapshot.error : "Intel telemetry collection failed")
	if (!Array.isArray(snapshot.devices) || !snapshot.devices.length)
		throw new Error("No Intel device telemetry available")
	return snapshot.devices.flatMap((value: unknown) => {
		if (!value || typeof value !== "object") return []
		const device = value as IntelMetric
		if (typeof device.id !== "string" || !/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(device.id)) return []
		const counter = (value: unknown) =>
			typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
		const measuredLoad = counter(device.loadPercent)
		const loadPercent =
			measuredLoad !== null && measuredLoad <= 100 && device.loadSource === "device" ? measuredLoad : null
		return [
			{
				id: device.id,
				usedBytes: counter(device.usedBytes),
				totalBytes: counter(device.totalBytes),
				loadPercent,
				loadSource: loadPercent === null ? null : ("device" as const),
				loadError:
					loadPercent === null
						? typeof device.loadError === "string"
							? device.loadError
							: "Intel engine activity counters unavailable"
						: null,
			},
		]
	})
}

async function intelMetrics(): Promise<IntelMetric[]> {
	let error = "Intel host telemetry service is unavailable"
	const paths = process.env.CLARA_INTEL_METRICS_PATH
		? [process.env.CLARA_INTEL_METRICS_PATH]
		: ["/run/host/run/clara/gpu-metrics.json", "/run/clara/gpu-metrics.json"]
	for (const path of paths) {
		try {
			const raw = await readFile(path, "utf8")
			return parseIntelSnapshot(JSON.parse(raw) as unknown)
		} catch (failure) {
			if ((failure as NodeJS.ErrnoException).code !== "ENOENT") {
				error = failure instanceof Error ? failure.message : "Intel telemetry file could not be read"
				break
			}
		}
	}
	// Preserve fresh VRAM readings if the host collector is down. A partial
	// process-based load must not masquerade as a whole-device measurement.
	try {
		const { stdout } = await exec("python3", [join(appRoot(), "scripts/clara-intel-metrics.py")], {
			timeout: 1500,
			maxBuffer: 64 * 1024,
		})
		return (JSON.parse(stdout) as IntelMetric[]).map((device) => ({
			...device,
			loadPercent: null,
			loadSource: null,
			loadError: error,
		}))
	} catch {
		return []
	}
}

async function readGpus(): Promise<SystemGpuMetric[]> {
	const nvidiaRead = collect(nvidiaMetrics, [])
	const cards = (await collect(() => readdir("/sys/class/drm"), [], 1500)).filter((name) => /^card\d+$/.test(name))
	let intelRead: Promise<IntelMetric[]> | undefined
	const devices = cards.map((card) =>
		collect(async (): Promise<SystemGpuMetric | null> => {
			const path = `/sys/class/drm/${card}/device`
			const [devicePath, vendor] = await Promise.all([realpath(path), readText(`${path}/vendor`)])
			if (!vendor) return null
			const id = devicePath.split("/").at(-1)!
			const intel = vendor === "0x8086" ? await (intelRead ??= collect(intelMetrics, [])) : []
			const [vramUsed, vramTotal, gttUsed, gttTotal, busy, temperatureCelsius] = await Promise.all([
				readNumber(`${path}/mem_info_vram_used`),
				readNumber(`${path}/mem_info_vram_total`),
				readNumber(`${path}/mem_info_gtt_used`),
				readNumber(`${path}/mem_info_gtt_total`),
				readNumber(`${path}/gpu_busy_percent`),
				collect(() => gpuTemperature(path), null, 1500),
			])
			const intelMetric = intel.find((gpu) => gpu.id === id)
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
				temperatureCelsius,
				loadSource: loadPercent === null ? null : (intelMetric?.loadSource ?? "device"),
				...(vendor === "0x8086"
					? {
							loadError:
								loadPercent === null
									? (intelMetric?.loadError ?? "Intel device telemetry unavailable")
									: null,
						}
					: {}),
			}
		}, null),
	)
	const [nvidia, others] = await Promise.all([nvidiaRead, Promise.all(devices)])
	return [
		...nvidia.map((gpu) => ({
			...gpu,
			temperatureCelsius:
				gpu.temperatureCelsius ?? others.find((other) => other?.id === gpu.id)?.temperatureCelsius ?? null,
		})),
		...others.filter((gpu): gpu is SystemGpuMetric => gpu !== null && !nvidia.some((item) => item.id === gpu.id)),
	].sort((a, b) => Number(a.integrated) - Number(b.integrated) || a.id.localeCompare(b.id))
}

async function readMemory(): Promise<SystemMemoryMetric> {
	const meminfo = await readText("/proc/meminfo")
	const total = totalmem()
	const availableKiB = meminfo?.match(/^MemAvailable:\s+(\d+)\s+kB/m)?.[1]
	const available = availableKiB === undefined ? freemem() : Number(availableKiB) * 1024
	return memory(total - available, total)
}

async function sample(): Promise<SystemMetrics> {
	const [gpus, ram, temperatures] = await Promise.all([
		readGpus(),
		collect(readMemory, memory(null, null)),
		collect(hostTemperatures, { cpuTemperatureCelsius: null, ramTemperatureCelsius: null }),
	])
	const current = cpuTimes()
	const elapsed = current && previousCpu ? current.total - previousCpu.total : 0
	const cpuLoadPercent =
		current && previousCpu && elapsed > 0 ? utilization(elapsed - (current.idle - previousCpu.idle), elapsed) : null
	if (current) previousCpu = current
	return {
		sampledAt: Date.now(),
		subconsciousActive: subconciousActive(),
		cpuLoadPercent,
		ram,
		gpus,
		...temperatures,
	}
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
