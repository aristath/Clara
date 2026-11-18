/** Validate JSON inputs without converting structured values into encoded strings. */
export function normalizePlaybookInputs(value, field = "inputs") {
	if (value === undefined || value === null) return undefined
	if (!isRecord(value)) throw new Error(`${field} must be an object`)
	const ancestors = new Set()
	function validate(item, path) {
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
	return value
}
function isRecord(value) {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
	)
}
export function parsePlaybookInputs(text) {
	if (!text.trim()) return undefined
	const value = JSON.parse(text)
	if (!isRecord(value)) throw new Error("inputs must be an object")
	return normalizePlaybookInputs(value)
}
