import type { MemoryValue } from "@clara/shared"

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
export function validMemoryValue(value: unknown, depth = 0): value is MemoryValue {
	if (depth > 16 || !object(value)) return false
	if (value.type === "number")
		return only(value, ["type", "number"]) && typeof value.number === "number" && Number.isFinite(value.number)
	if (value.type === "boolean") return only(value, ["type", "boolean"]) && typeof value.boolean === "boolean"
	if (value.type === "list")
		return (
			only(value, ["type", "items"]) &&
			Array.isArray(value.items) &&
			value.items.every((item) => validMemoryValue(item, depth + 1))
		)
	if (value.type === "reference")
		return only(value, ["type", "ref"]) && typeof value.ref === "string" && !!value.ref.trim()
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
