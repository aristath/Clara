export const DEFAULT_ACTIVITY_HEARTBEAT_MS = 1500

export function normalizeActivityHeartbeatMs(value: unknown): number {
	const numeric = typeof value === "number" ? value : Number(value)
	if (!Number.isFinite(numeric)) return DEFAULT_ACTIVITY_HEARTBEAT_MS
	return Math.max(100, Math.floor(numeric))
}
