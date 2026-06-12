import { error } from "$lib/server/http-kit"

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

export async function readJsonBody(request: Request): Promise<unknown> {
	try {
		return await request.json()
	} catch {
		error(400, "Invalid JSON")
	}
}

export async function readOptionalJsonBody(request: Request): Promise<unknown> {
	const raw = await request.text()
	if (!raw.trim()) return {}
	try {
		return JSON.parse(raw)
	} catch {
		error(400, "Invalid JSON")
	}
}

export async function readJsonObjectBody(request: Request): Promise<Record<string, unknown>> {
	const body = await readJsonBody(request)
	if (!isRecord(body)) error(400, "JSON body must be an object")
	return body
}

export async function readOptionalJsonObjectBody(request: Request): Promise<Record<string, unknown>> {
	const body = await readOptionalJsonBody(request)
	if (!isRecord(body)) error(400, "JSON body must be an object")
	return body
}

export function boundedQueryInteger(
	value: string | null,
	field: string,
	fallback: number,
	min: number,
	max: number,
): number {
	if (value === null || value.trim() === "") return fallback
	const parsed = Number(value)
	if (!Number.isFinite(parsed)) error(400, `${field} must be a finite number`)
	return Math.max(min, Math.min(max, Math.floor(parsed)))
}

export function optionalBodyNumber(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "number" || !Number.isFinite(value)) error(400, `${field} must be a finite number`)
	return value
}
