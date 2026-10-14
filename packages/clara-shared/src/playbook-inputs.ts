import type { PlaybookInputs } from "./types"

export function normalizePlaybookInputs(value: unknown, field = "inputs"): Record<string, string> | undefined {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) throw new Error(`${field} must be an object`)
	return Object.fromEntries(
		Object.entries(value).map(([key, raw]) => [key, normalizePlaybookInputValue(raw, `${field}.${key}`)]),
	)
}

function normalizePlaybookInputValue(value: unknown, field: string): string {
	if (typeof value === "string") return value
	if (Array.isArray(value) && value.every((item) => typeof item === "string")) return JSON.stringify(value)
	if (typeof value === "boolean") return String(value)
	if (typeof value === "number") {
		if (!Number.isFinite(value))
			throw new Error(`${field} must be a string, finite number, boolean, or string array`)
		return String(value)
	}
	throw new Error(`${field} must be a string, finite number, boolean, or string array`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Parse the run form without coercing its public JSON values. */
export function parsePlaybookInputs(text: string): PlaybookInputs | undefined {
	if (!text.trim()) return undefined
	const value: unknown = JSON.parse(text)
	if (!isRecord(value)) throw new Error("inputs must be an object")
	normalizePlaybookInputs(value)
	// Normalization above validates each value against the public union.
	return value as PlaybookInputs
}
