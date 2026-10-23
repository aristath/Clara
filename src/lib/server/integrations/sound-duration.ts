/** Timer-safe finite duration for a temporary breathing loop. */
export const DEFAULT_SOUND_LOOP_MS = 30_000
export function soundLoopDuration(value?: unknown): number {
	if (value === undefined) return DEFAULT_SOUND_LOOP_MS
	const match = typeof value === "string" ? /^(\d+(?:\.\d+)?)(ms|s)$/.exec(value.trim()) : null
	const milliseconds = match ? Number(match[1]) * (match[2] === "s" ? 1000 : 1) : NaN
	if (!Number.isSafeInteger(milliseconds) || milliseconds <= 0 || milliseconds > 2_147_483_647)
		throw new Error("Duration must be positive seconds or milliseconds, such as 20s or 1500ms.")
	return milliseconds
}
