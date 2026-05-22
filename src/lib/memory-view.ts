import { formatLocalDateTime } from "$lib/local-datetime"

export interface MemoryRecord {
	id: string
	content: string
	tags: unknown
	metadata: unknown
	created_at: number | null
	updated_at: number | null
	last_seen_at: number | null
	salience: number | null
	decay_lambda: number | null
	version: number | null
	score?: number | null
}

export interface MemoryStats {
	totalMemories: number
	recentMemories: number
	avgSalience?: string
	decayStats?: {
		total: number
		avgLambda: string
		minSalience: string
		maxSalience: string
	}
	source: string
	baseUrl?: string
	dbPath?: string
	system?: { uptime?: { seconds: number; days: number; hours: number }; heapUsed?: number }
	config?: Record<string, unknown>
}

export function formatMemoryTime(value: number | null): string {
	if (!value) return "unknown"
	return formatLocalDateTime(value)
}

export function shortMemoryId(id: string): string {
	return id.slice(0, 8)
}

export function memoryPercent(value: number | null): string {
	if (value === null || value === undefined) return "?"
	return `${Math.round(value * 100)}%`
}

export function memoryScore(value: number): string {
	return `${Math.round(value * 100)}%`
}

export function jsonPreview(value: unknown): string {
	if (value === null || value === undefined || value === "") return "none"
	if (typeof value === "string") return value
	return JSON.stringify(value, null, 2)
}
