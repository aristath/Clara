export function normalizePlaybookInputs(value: unknown, field = "inputs"): Record<string, string> | undefined {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) throw new Error(`${field} must be an object`)
	return Object.fromEntries(
		Object.entries(value).map(([key, raw]) => [key, normalizePlaybookInputValue(raw, `${field}.${key}`)]),
	)
}

function normalizePlaybookInputValue(value: unknown, field: string): string {
	if (typeof value === "string") return value
	if (typeof value === "boolean") return String(value)
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error(`${field} must be a string, finite number, or boolean`)
		return String(value)
	}
	throw new Error(`${field} must be a string, finite number, or boolean`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
