export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function finiteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value)
}

export function positiveId(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) > 0
}

export function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.trunc(value)))
}
