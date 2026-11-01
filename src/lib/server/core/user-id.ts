export function sanitizeUserId(value: string): string {
	const cleaned = cleanUserId(value)
	return cleaned || "user"
}

export function requireUserId(value: string, field = "user id"): string {
	const cleaned = cleanUserId(value)
	if (!cleaned) throw new Error(`${field} is required`)
	return cleaned
}

function cleanUserId(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
}
