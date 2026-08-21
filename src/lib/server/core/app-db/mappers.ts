export function encodeJson(value: unknown): string {
	return JSON.stringify(value ?? null)
}

export function decodeJson<T = unknown>(value: string): T {
	return JSON.parse(value) as T
}
