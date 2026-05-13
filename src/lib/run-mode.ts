export type RunMode = "fast" | "balanced" | "deep"

export function normalizeRunMode(value: unknown): RunMode {
	return value === "fast" || value === "deep" ? value : "balanced"
}
