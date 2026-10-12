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

export function ResourceMeter({ label, value, detail }: { label: string; value: number | null; detail: string }) {
	const percent = value !== null && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : null
	return (
		<div
			className="resource-meter"
			role="meter"
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={percent ?? undefined}
			aria-valuetext={percent === null ? "Unavailable" : `${Math.round(percent)}%`}
			title={`${label}: ${percent === null ? "unavailable" : `${Math.round(percent)}%`} · ${detail}`}
		>
			<div className="resource-meter-caption">
				<span>{label}</span>
				<span>{percent === null ? "—" : `${Math.round(percent)}%`}</span>
			</div>
			<div className="resource-meter-leds" aria-hidden="true">
				{segments.map((index) => (
					<span
						key={index}
						className="resource-meter-led"
						data-color={index < 5 ? "green" : index < 8 ? "yellow" : "red"}
						data-lit={percent !== null && percent > index * 10}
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
				setMetrics(result)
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
				{(metrics?.gpus ?? placeholders).map((gpu) => {
					const label = gpu.integrated
						? `iGPU${++integratedIndex > 1 ? integratedIndex : ""}`
						: `GPU${++discreteIndex}`
					const identity = `${gpu.name} (${gpu.id})`
					return (
						<div className="systembar-pair" key={gpu.id}>
							<ResourceMeter
								label={`${label} ${gpu.memoryKind === "shared" ? "RAM" : "VRAM"}`}
								value={online ? gpu.memory.loadPercent : null}
								detail={`${identity} · ${memoryDetail(gpu.memory)}${gpu.memoryKind === "shared" ? " · Reserved and shared GPU memory" : ""}`}
							/>
							<ResourceMeter
								label={`${label} load`}
								value={online ? gpu.loadPercent : null}
								detail={`${identity}${gpu.loadSource === "visible-processes" ? " · Activity of readable GPU processes" : ""}${gpu.loadError ? ` · ${gpu.loadError}` : ""}`}
							/>
						</div>
					)
				})}
				<div className="systembar-pair">
					<ResourceMeter
						label="CPU load"
						value={online ? (metrics?.cpuLoadPercent ?? null) : null}
						detail="Host CPU usage across all cores"
					/>
					<ResourceMeter
						label="RAM load"
						value={online ? (metrics?.ram.loadPercent ?? null) : null}
						detail={memoryDetail(metrics?.ram ?? emptyMemory)}
					/>
				</div>
			</div>
		</footer>
	)
}
