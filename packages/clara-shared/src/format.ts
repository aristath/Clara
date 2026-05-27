import { formatLocalDateTime } from "./local-datetime.ts"

export function formatRelativeAge(ms: number | null | undefined): string {
	if (ms === null || ms === undefined) return "n/a"
	const abs = Math.abs(ms)
	const suffix = ms < 0 ? " ago" : ""
	if (abs < 60_000) return `${Math.ceil(abs / 1000)}s${suffix}`
	if (abs < 3_600_000) return `${Math.ceil(abs / 60_000)}m${suffix}`
	return `${Math.ceil(abs / 3_600_000)}h${suffix}`
}

export function formatElapsedDuration(ms: number): string {
	if (ms < 60_000) return `${Math.floor(ms / 1000)}s`
	if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`
	return `${Math.floor(ms / 3_600_000)}h`
}

export function formatRoundedDuration(ms: number): string {
	if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`
	if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
	if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h`
	return `${Math.round(ms / 86_400_000)}d`
}

export function formatDateTime(value: number | string | Date | null | undefined, fallback = "n/a"): string {
	if (!value) return fallback
	const date = value instanceof Date ? value : new Date(value)
	return Number.isFinite(date.getTime()) ? date.toLocaleString() : fallback
}

export function formatTimeOfDay(value: number | string | Date | null | undefined, fallback = "n/a"): string {
	if (!value) return fallback
	const date = value instanceof Date ? value : new Date(value)
	return Number.isFinite(date.getTime()) ? date.toLocaleTimeString() : fallback
}

export function formatFileSize(bytes: number | null | undefined, fallback = "-"): string {
	if (bytes === null || bytes === undefined) return fallback
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatFileDate(value: string | null | undefined): string {
	return formatDateTime(value, "-")
}

export function formatMemoryTime(value: number | null | undefined): string {
	if (!value) return "unknown"
	try {
		return formatLocalDateTime(value)
	} catch {
		return "unknown"
	}
}
