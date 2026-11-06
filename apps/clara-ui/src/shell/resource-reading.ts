export type ReadingKind = "percent" | "cpu" | "gpu" | "ram"

export const resourceThresholds: Record<ReadingKind, [number, number, number]> = {
	percent: [50, 80, 95],
	cpu: [60, 80, 95],
	gpu: [60, 75, 85],
	ram: [50, 65, 80],
}

export function resourceValue(value: number | null, kind: ReadingKind): number | null {
	if (value === null || !Number.isFinite(value) || value < 0) return null
	return kind === "percent" ? Math.min(100, value) : value <= 150 ? value : null
}

export function resourceSeverity(value: number | null, kind: ReadingKind) {
	if (value === null) return undefined
	return (["low", "mid", "high", "critical"] as const)[
		resourceThresholds[kind].filter((threshold) => Math.round(value) >= threshold).length
	]
}
