export { formatMemoryTime } from "./format.ts"
export type { MemoryRecord, MemoryStats } from "./types.ts"

export function shortMemoryId(id: string): string {
	return id.slice(0, 8)
}

export function memoryPercent(value: number | null | undefined): string {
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
