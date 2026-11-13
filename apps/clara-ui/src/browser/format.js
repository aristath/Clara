export function formatRelativeAge(ms) {
	if (ms === null || ms === undefined) return "n/a"
	const abs = Math.abs(ms)
	const suffix = ms < 0 ? " ago" : ""
	if (abs < 60_000) return `${Math.ceil(abs / 1000)}s${suffix}`
	if (abs < 3_600_000) return `${Math.ceil(abs / 60_000)}m${suffix}`
	return `${Math.ceil(abs / 3_600_000)}h${suffix}`
}
export function formatElapsedDuration(ms) {
	if (ms < 60_000) return `${Math.floor(ms / 1000)}s`
	if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
	return `${Math.floor(ms / 3_600_000)}h`
}
export function formatRoundedDuration(ms) {
	if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
	if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`
	return `${Math.round(ms / 86_400_000)}d`
}
export function formatDateTime(value, fallback = "n/a") {
	if (!value) return fallback
	const date = value instanceof Date ? value : new Date(value)
	return Number.isFinite(date.getTime()) ? date.toLocaleString() : fallback
}
export function formatTimeOfDay(value, fallback = "n/a") {
	if (!value) return fallback
	const date = value instanceof Date ? value : new Date(value)
	return Number.isFinite(date.getTime()) ? date.toLocaleTimeString() : fallback
}
export function formatFileSize(bytes, fallback = "-") {
	if (bytes === null || bytes === undefined) return fallback
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
export function formatFileDate(value) {
	return formatDateTime(value, "-")
}
