import type { SystemGpuMetric, SystemMemoryMetric, SystemMetrics } from "@clara/shared"
import { lazy, Suspense, useEffect, useState } from "react"
import { useAuthStatus } from "@/components/auth-context"
import { clara } from "@/client"

const SubconsciousInspector = lazy(() => import("@/features/subconscious/SubconsciousInspector"))

const emptyMemory: SystemMemoryMetric = { usedBytes: null, totalBytes: null, loadPercent: null }
const placeholders: SystemGpuMetric[] = [false, false, true].map((integrated, index) => ({
	id: `pending-${index}`,
	name: "GPU",
	integrated,
	memoryKind: integrated ? "shared" : "vram",
	memory: emptyMemory,
	loadPercent: null,
	loadSource: null,
	temperatureCelsius: null,
}))

function memoryDetail(metric: SystemMemoryMetric) {
	if (metric.usedBytes === null || metric.totalBytes === null) return "Memory unavailable"
	return `${(metric.usedBytes / 1024 ** 3).toFixed(1)} / ${(metric.totalBytes / 1024 ** 3).toFixed(1)} GiB`
}

type ReadingKind = "percent" | "cpu" | "gpu" | "ram"
const thresholds: Record<ReadingKind, [number, number, number]> = {
	percent: [50, 80, 95],
	cpu: [60, 80, 95],
	gpu: [60, 75, 85],
	ram: [50, 65, 80],
}
const levels = ["low", "mid", "high", "critical"] as const

/** Text-only measurements; severity is also available without relying on colour. */
export function ResourceReading({
	label,
	caption = label,
	value,
	detail,
	sampledAt,
	kind = "percent",
}: {
	label: string
	caption?: string
	value: number | null
	detail: string
	sampledAt?: number
	kind?: ReadingKind
}) {
	const current =
		value !== null && Number.isFinite(value) && value >= 0
			? kind === "percent"
				? Math.min(100, value)
				: value <= 150
					? value
					: null
			: null
	const [lastReading, setLastReading] = useState(() => ({ value: current, detail, at: sampledAt ?? Date.now() }))
	const receivedAt = sampledAt ?? lastReading.at
	if (
		current !== null &&
		(current !== lastReading.value || detail !== lastReading.detail || receivedAt !== lastReading.at)
	)
		setLastReading({ value: current, detail, at: receivedAt })
	const displayed = current ?? lastReading.value
	const stale = current === null && displayed !== null
	const status = current !== null ? "live" : stale ? "stale" : "unavailable"
	const unit = kind === "percent" ? "%" : "°C"
	const bands = thresholds[kind]
	const rounded = displayed === null ? null : Math.round(displayed)
	const level = rounded === null ? undefined : levels[bands.filter((threshold) => rounded >= threshold).length]
	const formatted = rounded === null ? "—" : `${rounded}${unit}`
	const valueText =
		displayed === null
			? "Unavailable; retrying"
			: `${formatted} · ${level}${stale ? " (last known; retrying)" : ""}`
	const readingDetail = stale
		? `${lastReading.detail} · Last received ${new Date(lastReading.at).toLocaleTimeString()} · Retrying automatically`
		: displayed === null
			? `${detail} · Retrying automatically`
			: detail
	return (
		<span
			className="resource-reading"
			data-status={status}
			data-level={level}
			role="meter"
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={kind === "percent" ? 100 : 150}
			aria-valuenow={displayed ?? undefined}
			aria-valuetext={valueText}
			title={`${label}: ${valueText} · ${readingDetail} · Low <${bands[0]}${unit}; mid ≥${bands[0]}${unit}; high ≥${bands[1]}${unit}; critical ≥${bands[2]}${unit}`}
		>
			<span className="resource-label">{caption}</span>
			<span className="resource-value">
				{stale ? "~" : ""}
				{formatted}
			</span>
		</span>
	)
}

/** App-wide host telemetry, sampled without overlapping browser requests. */
export function SystemBar() {
	const [inspecting, setInspecting] = useState(false)
	const canInspect = useAuthStatus()?.canInspectSubconscious === true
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
					// Keep failed devices mounted so their last readings survive a missed probe.
					const byId = new Map(result.gpus.map((gpu) => [gpu.id, gpu]))
					for (const gpu of previous?.gpus ?? []) {
						if (!byId.has(gpu.id))
							byId.set(gpu.id, {
								...gpu,
								memory: emptyMemory,
								loadPercent: null,
								temperatureCelsius: null,
							})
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
	const subconsciousState = !online ? "unknown" : metrics?.subconsciousActive ? "active" : "idle"
	const subconsciousLabel =
		subconsciousState === "unknown"
			? "Subconscious status unavailable"
			: subconsciousState === "active"
				? "Subconscious working"
				: "Subconscious idle"
	return (
		<footer className="app-systembar" aria-label="Host resource usage">
			<div className="systembar-meters">
				{(metrics?.gpus.length ? metrics.gpus : placeholders).map((gpu) => {
					const label = gpu.integrated
						? `iGPU${++integratedIndex > 1 ? integratedIndex : ""}`
						: `GPU${++discreteIndex}`
					const identity = `${gpu.name} (${gpu.id})`
					return (
						<div className="systembar-group" key={gpu.id}>
							<ResourceReading
								sampledAt={metrics?.sampledAt}
								label={`${label} load`}
								caption={label}
								value={online ? gpu.loadPercent : null}
								detail={`${identity}${gpu.loadSource === "visible-processes" ? " · Activity of readable GPU processes" : ""}${gpu.loadError ? ` · ${gpu.loadError}` : ""}`}
							/>
							<ResourceReading
								sampledAt={metrics?.sampledAt}
								caption={gpu.memoryKind === "shared" ? "RAM" : "VRAM"}
								label={`${label} ${gpu.memoryKind === "shared" ? "RAM" : "VRAM"}`}
								value={online ? gpu.memory.loadPercent : null}
								detail={`${identity} · ${memoryDetail(gpu.memory)}${gpu.memoryKind === "shared" ? " · Reserved and shared GPU memory" : ""}`}
							/>
							<ResourceReading
								label={`${label} temperature`}
								caption="Temp"
								kind="gpu"
								value={online ? (gpu.temperatureCelsius ?? null) : null}
								sampledAt={metrics?.sampledAt}
								detail={`${identity} · GPU core/edge temperature`}
							/>
						</div>
					)
				})}
				<div className="systembar-group systembar-cpu">
					<div className="systembar-cpu-load">
						{canInspect ? (
							<button
								type="button"
								className="subconscious-inspect-button"
								aria-label="Inspect subconscious"
								title={`${subconsciousLabel}. Open read-only inspector.`}
								onClick={() => setInspecting(true)}
							>
								<span
									className="subconscious-indicator"
									data-state={subconsciousState}
									role="status"
									aria-label={subconsciousLabel}
								>
									<span aria-hidden="true">🧠</span>
								</span>
							</button>
						) : (
							<span
								className="subconscious-indicator"
								data-state={subconsciousState}
								role="status"
								aria-label={subconsciousLabel}
								title={`${subconsciousLabel}. Includes private thinking and context processing.`}
							>
								<span aria-hidden="true">🧠</span>
							</span>
						)}
						<ResourceReading
							sampledAt={metrics?.sampledAt}
							label="CPU load"
							caption="CPU"
							value={online ? (metrics?.cpuLoadPercent ?? null) : null}
							detail="Host CPU usage across all cores"
						/>
					</div>
					<ResourceReading
						label="CPU temperature"
						caption="Temp"
						kind="cpu"
						value={online ? (metrics?.cpuTemperatureCelsius ?? null) : null}
						sampledAt={metrics?.sampledAt}
						detail="Hottest CPU package/core sensor"
					/>
				</div>
				<div className="systembar-group">
					<ResourceReading
						sampledAt={metrics?.sampledAt}
						label="RAM load"
						caption="RAM"
						value={online ? (metrics?.ram.loadPercent ?? null) : null}
						detail={memoryDetail(metrics?.ram ?? emptyMemory)}
					/>
					<ResourceReading
						label="RAM temperature"
						caption="Temp"
						kind="ram"
						value={online ? (metrics?.ramTemperatureCelsius ?? null) : null}
						sampledAt={metrics?.sampledAt}
						detail="Hottest RAM module sensor"
					/>
				</div>
			</div>
			{canInspect && inspecting && (
				<Suspense fallback={<span role="status">Opening inspector…</span>}>
					<SubconsciousInspector onClose={() => setInspecting(false)} />
				</Suspense>
			)}
		</footer>
	)
}
