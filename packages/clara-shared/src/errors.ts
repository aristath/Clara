export function errorMessage(error: unknown, fallback = "Unknown error"): string {
	if (error instanceof Error && error.message) return error.message
	if (typeof error === "string" && error) return error
	return fallback
}

export function errorName(error: unknown): string {
	if (error instanceof Error) return error.name
	if (error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string") {
		return (error as { name: string }).name
	}
	return ""
}

export function errorCode(error: unknown): string {
	if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
		return (error as { code: string }).code
	}
	return ""
}

export function errorStatus(error: unknown): number | null {
	if (error && typeof error === "object" && typeof (error as { status?: unknown }).status === "number") {
		return (error as { status: number }).status
	}
	return null
}

export function isAbortError(error: unknown): boolean {
	return errorName(error) === "AbortError"
}
