import type { SystemGpuMetric, SystemMemoryMetric, SystemMetrics } from "@clara/shared"
import { useEffect, useState } from "react"
import { clara } from "@/client"

const segments = Array.from({ length: 10 }, (_, index) => index)
const emptyMemory: SystemMemoryMetric = { usedBytes: null, totalBytes: null, loadPercent: null }
const placeholders: SystemGpuMetric[] = [false, false, true].map((integrated, index) => ({
	id: `pending-${index}`,
	name: "GPU",
	integrated,
	memoryKind: integrated ? "shared" : "vram",
	memory: emptyMemory,
	loadPercent: null,
	loadSource: null,
}))

function memoryDetail(metric: SystemMemoryMetric) {
	if (metric.usedBytes === null || metric.totalBytes === null) return "Memory unavailable"
	return `${(metric.usedBytes / 1024 ** 3).toFixed(1)} / ${(metric.totalBytes / 1024 ** 3).toFixed(1)} GiB`
}

export function ResourceMeter({
	label,
	value,
	detail,
	sampledAt,
}: {
	label: string
	value: number | null
	detail: string
	sampledAt?: number
}) {
	const percent = value !== null && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
	const [lastReading, setLastReading] = useState(() => ({ value: percent, detail, at: sampledAt ?? Date.now() }))
	const receivedAt = sampledAt ?? lastReading.at
	if (
		percent !== null &&
		(percent !== lastReading.value || detail !== lastReading.detail || receivedAt !== lastReading.at)
	)
		setLastReading({ value: percent, detail, at: receivedAt })
	const displayed = percent ?? lastReading.value
	const stale = percent === null && displayed !== null
	const status = percent !== null ? "live" : stale ? "stale" : "unavailable"
	const valueText =
		displayed === null ? "Retrying" : `${Math.round(displayed)}%${stale ? " (last known; retrying)" : ""}`
	const readingDetail = stale
		? `${lastReading.detail} · Last received ${new Date(lastReading.at).toLocaleTimeString()} · Retrying automatically${detail !== lastReading.detail ? ` · ${detail}` : ""}`
		: displayed === null
			? `${detail} · Retrying automatically`
			: detail
	return (
		<div
			className="resource-meter"
			data-status={status}
			role="meter"
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={displayed ?? undefined}
			aria-valuetext={valueText}
			title={`${label}: ${valueText} · ${readingDetail}`}
		>
			<div className="resource-meter-caption">
				<span>{label}</span>
				<span>{displayed === null ? "↻" : `${stale ? "~" : ""}${Math.round(displayed)}%`}</span>
			</div>
			<div className="resource-meter-leds" aria-hidden="true">
				{segments.map((index) => (
					<span
						key={index}
						className="resource-meter-led"
						data-color={index < 5 ? "green" : index < 8 ? "yellow" : "red"}
						data-lit={displayed !== null && displayed > index * 10}
					/>
				))}
			</div>
		</div>
	)
}

/** App-wide host telemetry, sampled without overlapping browser requests. */
export function SystemBar() {
	const [metrics, setMetrics] = useState<SystemMetrics | null>(null)
	const [online, setOnline] = useState(false)
	useEffect(() => {
		const controller = new AbortController()
		let timer: ReturnType<typeof setTimeout> | undefined
		const refresh = async () => {
			try {
				const result = await clara.system.metrics(
					AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
				)
				if (controller.signal.aborted) return
				setMetrics((previous) => {
					// A failed device probe must not unmount its meters and lose their last readings.
					const byId = new Map(result.gpus.map((gpu) => [gpu.id, gpu]))
					for (const gpu of previous?.gpus ?? []) {
						if (!byId.has(gpu.id)) byId.set(gpu.id, { ...gpu, memory: emptyMemory, loadPercent: null })
						else {
							const current = byId.get(gpu.id)!
							if (current.memory.totalBytes === null)
								byId.set(gpu.id, {
									...current,
									name: gpu.name,
									integrated: gpu.integrated,
									memoryKind: gpu.memoryKind,
								})
						}
					}
					return {
						...result,
						gpus: [...byId.values()].sort(
							(a, b) => Number(a.integrated) - Number(b.integrated) || a.id.localeCompare(b.id),
						),
					}
				})
				setOnline(true)
			} catch {
				if (!controller.signal.aborted) setOnline(false)
			}
			if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 2000)
		}
		void refresh()
		return () => {
			controller.abort()
			clearTimeout(timer)
		}
	}, [])
	let discreteIndex = 0
	let integratedIndex = 0
	return (
		<footer className="app-systembar" aria-label="Host resource usage">
			<div className="systembar-meters">
				{(metrics?.gpus.length ? metrics.gpus : placeholders).map((gpu) => {
					const label = gpu.integrated
						? `iGPU${++integratedIndex > 1 ? integratedIndex : ""}`
						: `GPU${++discreteIndex}`
					const identity = `${gpu.name} (${gpu.id})`
					return (
						<div className="systembar-pair" key={gpu.id}>
							<ResourceMeter
								sampledAt={metrics?.sampledAt}
								label={`${label} ${gpu.memoryKind === "shared" ? "RAM" : "VRAM"}`}
								value={online ? gpu.memory.loadPercent : null}
								detail={`${identity} · ${memoryDetail(gpu.memory)}${gpu.memoryKind === "shared" ? " · Reserved and shared GPU memory" : ""}`}
							/>
							<ResourceMeter
								sampledAt={metrics?.sampledAt}
								label={`${label} load`}
								value={online ? gpu.loadPercent : null}
								detail={`${identity}${gpu.loadSource === "visible-processes" ? " · Activity of readable GPU processes" : ""}${gpu.loadError ? ` · ${gpu.loadError}` : ""}`}
							/>
						</div>
					)
				})}
				<div className="systembar-pair">
					<ResourceMeter
						sampledAt={metrics?.sampledAt}
						label="CPU load"
						value={online ? (metrics?.cpuLoadPercent ?? null) : null}
						detail="Host CPU usage across all cores"
					/>
					<ResourceMeter
						sampledAt={metrics?.sampledAt}
						label="RAM load"
						value={online ? (metrics?.ram.loadPercent ?? null) : null}
						detail={memoryDetail(metrics?.ram ?? emptyMemory)}
					/>
				</div>
			</div>
		</footer>
	)
}
