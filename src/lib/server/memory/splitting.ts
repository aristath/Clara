import type { Settings, MemoryTaxonomies, MemoryValue } from "@clara/shared"
import { memoryCompletion } from "./model"

export interface SplitMemory {
	text: string
	taxonomies: MemoryTaxonomies
}
export type MemorySplitter = (memory: string, signal?: AbortSignal) => Promise<SplitMemory[]>
const object = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value)
const only = (value: Record<string, unknown>, keys: string[]) => Object.keys(value).every((key) => keys.includes(key))
const date = (value: unknown) => {
	if (typeof value !== "string" || !/^[0-9]{4}(?:-[0-9]{2}(?:-[0-9]{2})?)?$/.test(value)) return false
	const full = value.length === 4 ? value + "-01-01" : value.length === 7 ? value + "-01" : value
	const parsed = new Date(full + "T00:00:00Z")
	return (
		Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === full && Number(value.slice(0, 4)) > 0
	)
}
function metadataValue(value: unknown, depth = 0): value is MemoryValue {
	if (depth > 16 || !object(value)) return false
	if (value.type === "number")
		return only(value, ["type", "number"]) && typeof value.number === "number" && Number.isFinite(value.number)
	if (value.type === "boolean") return only(value, ["type", "boolean"]) && typeof value.boolean === "boolean"
	if (value.type === "list")
		return (
			only(value, ["type", "items"]) &&
			Array.isArray(value.items) &&
			value.items.every((item) => metadataValue(item, depth + 1))
		)
	if (value.type === "text")
		return only(value, ["type", "text"]) && typeof value.text === "string" && !!value.text.trim()
	if (value.type !== "time" || !only(value, ["type", "time"]) || !object(value.time)) return false
	const t = value.time
	if (!only(t, ["date", "start", "end", "approximate", "unknown", "description"])) return false
	for (const key of ["date", "start", "end"]) if (t[key] !== undefined && !date(t[key])) return false
	for (const key of ["approximate", "unknown"]) if (t[key] !== undefined && typeof t[key] !== "boolean") return false
	if (t.description !== undefined && typeof t.description !== "string") return false
	if (t.date !== undefined) return t.start === undefined && t.end === undefined && t.unknown !== true
	if (t.unknown === true) return t.start === undefined && t.end === undefined
	if (typeof t.start === "string" && typeof t.end === "string" && t.start.padEnd(10, "0") > t.end.padEnd(10, "9"))
		return false
	return t.start !== undefined || t.end !== undefined
}
export function parseSplitMemories(text: string): SplitMemory[] {
	const value: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1"))
	if (!Array.isArray(value) || !value.length) throw new Error("The split response must contain at least one memory")
	for (const part of value) {
		if (
			!object(part) ||
			!only(part, ["text", "taxonomies"]) ||
			typeof part.text !== "string" ||
			!part.text.trim() ||
			!object(part.taxonomies)
		)
			throw new Error("Each proposed memory needs complete text and its own taxonomies", { cause: part })
		const names = new Set<string>()
		for (const [key, raw] of Object.entries(part.taxonomies)) {
			const values = Array.isArray(raw) ? raw : [raw]
			if (
				!key.trim() ||
				names.has(key.trim()) ||
				Buffer.byteLength(key, "utf8") > 256 ||
				key.includes("\0") ||
				key.includes("\r") ||
				key.includes("\n") ||
				!values.every((value) => metadataValue(value))
			)
				throw new Error(`Invalid metadata for taxonomy "${key}"`, { cause: part })
			names.add(key.trim())
			part.taxonomies[key] = values
		}
	}
	return value as SplitMemory[]
}
/** Standalone splitting request; no conversation, SOUL or tools. */
export function memorySplitter(settings: Settings, prompt: string): MemorySplitter {
	return async (memory, signal) => {
		const text = await memoryCompletion(settings, prompt, memory, signal)
		try {
			return parseSplitMemories(text)
		} catch (error) {
			throw Object.assign(
				new Error(error instanceof Error ? error.message : "Invalid split response", { cause: error }),
				{ modelResponse: text },
			)
		}
	}
}
