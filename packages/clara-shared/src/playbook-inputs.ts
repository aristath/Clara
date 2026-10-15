import type { PlaybookInputs } from "./types"

/** Validate JSON inputs without converting structured values into encoded strings. */
export function normalizePlaybookInputs(value: unknown, field = "inputs"): PlaybookInputs | undefined {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) throw new Error(`${field} must be an object`)
	const ancestors = new Set<object>()
	function validate(item: unknown, path: string): void {
		if (item === null || typeof item === "string" || typeof item === "boolean") return
		if (typeof item === "number" && Number.isFinite(item)) return
		if (
			typeof item !== "object" ||
			item === null ||
			(!Array.isArray(item) && !isRecord(item)) ||
			ancestors.has(item)
		)
			throw new Error(`${path} must be a JSON value`)
		ancestors.add(item)
		for (const [key, child] of Object.entries(item)) validate(child, `${path}.${key}`)
		ancestors.delete(item)
	}
	validate(value, field)
	return value as PlaybookInputs
}

/** Environment variables are strings; preserve literal strings and encode other JSON once. */
export function serializePlaybookInputs(value: PlaybookInputs | undefined): Record<string, string> | undefined {
	const inputs = normalizePlaybookInputs(value)
	return (
		inputs &&
		Object.fromEntries(
			Object.entries(inputs).map(([key, item]) => [key, typeof item === "string" ? item : JSON.stringify(item)]),
		)
	)
}
function isRecord(value: unknown): value is Record<string, unknown> {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
	)
}
export function parsePlaybookInputs(text: string): PlaybookInputs | undefined {
	if (!text.trim()) return undefined
	const value: unknown = JSON.parse(text)
	if (!isRecord(value)) throw new Error("inputs must be an object")
	return normalizePlaybookInputs(value)
}
