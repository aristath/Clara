export function errorMessage(error, fallback = "Unknown error") {
	if (error instanceof Error && error.message) return error.message
	if (typeof error === "string" && error) return error
	return fallback
}
export function errorName(error) {
	if (error instanceof Error) return error.name
	if (error && typeof error === "object" && typeof error.name === "string") {
		return error.name
	}
	return ""
}
export function errorCode(error) {
	if (error && typeof error === "object" && typeof error.code === "string") {
		return error.code
	}
	return ""
}
export function errorStatus(error) {
	if (error && typeof error === "object" && typeof error.status === "number") {
		return error.status
	}
	return null
}
export function isAbortError(error) {
	return errorName(error) === "AbortError"
}
