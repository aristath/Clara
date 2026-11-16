export const resourceThresholds = {
	percent: [50, 80, 95],
	cpu: [60, 80, 95],
	gpu: [60, 75, 85],
	ram: [50, 65, 80],
}
export function resourceValue(value, kind) {
	if (value === null || !Number.isFinite(value) || value < 0) return null
	return kind === "percent" ? Math.min(100, value) : value <= 150 ? value : null
}
export function resourceSeverity(value, kind) {
	if (value === null) return undefined
	return ["low", "mid", "high", "critical"][
		resourceThresholds[kind].filter((threshold) => Math.round(value) >= threshold).length
	]
}
