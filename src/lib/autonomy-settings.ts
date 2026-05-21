export const AUTONOMY_KINDS = ["generic", "user"] as const

export type AutonomyKind = typeof AUTONOMY_KINDS[number]

export interface AutonomyMomentSettings {
	enabled: boolean
	intervalMs: number
	minIdleMs: number
}

export type AutonomySettings = Record<AutonomyKind, AutonomyMomentSettings>

export const DEFAULT_GENERIC_AUTONOMY_INTERVAL_MS = 30 * 60 * 1000
export const DEFAULT_USER_AUTONOMY_INTERVAL_MS = 5 * 60 * 1000
export const DEFAULT_GENERIC_AUTONOMY_MIN_IDLE_MS = 10 * 60 * 1000
export const DEFAULT_USER_AUTONOMY_MIN_IDLE_MS = 60 * 1000

export const DEFAULT_AUTONOMY_SETTINGS: AutonomySettings = {
	generic: {
		enabled: true,
		intervalMs: DEFAULT_GENERIC_AUTONOMY_INTERVAL_MS,
		minIdleMs: DEFAULT_GENERIC_AUTONOMY_MIN_IDLE_MS,
	},
	user: {
		enabled: true,
		intervalMs: DEFAULT_USER_AUTONOMY_INTERVAL_MS,
		minIdleMs: DEFAULT_USER_AUTONOMY_MIN_IDLE_MS,
	},
}

export function normalizeAutonomySettings(input: unknown): AutonomySettings {
	const raw = isRecord(input) ? input : {}
	return {
		generic: normalizeMoment(raw.generic, DEFAULT_AUTONOMY_SETTINGS.generic),
		user: normalizeMoment(raw.user, DEFAULT_AUTONOMY_SETTINGS.user),
	}
}

function normalizeAutonomyIntervalMs(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(1000, Math.floor(value))
}

function normalizeAutonomyMinIdleMs(value: unknown, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(0, Math.floor(value))
}

function normalizeMoment(input: unknown, fallback: AutonomyMomentSettings): AutonomyMomentSettings {
	const raw = isRecord(input) ? input : {}
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : fallback.enabled,
		intervalMs: normalizeAutonomyIntervalMs(raw.intervalMs, fallback.intervalMs),
		minIdleMs: normalizeAutonomyMinIdleMs(raw.minIdleMs, fallback.minIdleMs),
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
