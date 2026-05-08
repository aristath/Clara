import type { MemoryRecord, MemorySearchMatch } from "../store"
import type { PgRecordRow, PgSearchRow } from "./types"

export function toPgvectorRecord(row: PgRecordRow): MemoryRecord {
	const payload = isRecord(row.payload) ? row.payload : {}
	const metadata = publicPayloadMetadata(payload)
	return {
		id: String(row.id ?? ""),
		content: stringField(payload.data),
		primary_sector: stringField(metadata.primary_sector ?? metadata.sector),
		tags: metadata.tags ?? null,
		metadata,
		created_at: toMillis(payload.createdAt),
		updated_at: toMillis(payload.updatedAt),
		last_seen_at: toMillis(metadata.last_seen_at ?? metadata.lastSeenAt),
		salience: numberField(metadata.salience),
		decay_lambda: numberField(metadata.decay_lambda),
		version: numberField(metadata.version),
	}
}

export function toPgvectorSearchMatch(row: PgSearchRow, similarityEligible: boolean): MemorySearchMatch {
	const record = toPgvectorRecord(row)
	const similarity = normalizedSimilarity(row.similarity)
	return {
		...record,
		relevance: similarity,
		similarity: similarityEligible ? similarity : null,
	}
}

export function toMillis(value: unknown): number | null {
	if (typeof value !== "string" || !value.trim()) return null
	const time = Date.parse(value)
	return Number.isFinite(time) ? time : null
}

export function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback
	return Math.max(min, Math.min(max, Math.trunc(value)))
}

export function clampNumber(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min
	return Math.max(min, Math.min(max, value))
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function stringField(value: unknown): string {
	return typeof value === "string" ? value : ""
}

export function numberField(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value)
		return Number.isFinite(parsed) ? parsed : null
	}
	return null
}

export function publicPayloadMetadata(payload: Record<string, unknown>): Record<string, unknown> {
	const metadata: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(payload)) {
		if (!PGVECTOR_PAYLOAD_INTERNAL_KEYS.has(key)) metadata[key] = value
	}
	return metadata
}

export function intFromEnv(value: string | undefined): number | undefined {
	if (!value) return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) ? Math.floor(parsed) : undefined
}

export function pgIdentifier(name: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Invalid pgvector collection name: ${name}`)
	return `"${name.toLowerCase()}"`
}

export function pgJsonKey(key: string): string {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid pgvector filter key: ${key}`)
	return `'${key}'`
}

export function pgVectorLiteral(vector: number[]): string {
	if (!vector.length) throw new Error("Cannot query pgvector with an empty embedding")
	if (vector.some((value) => !Number.isFinite(value))) throw new Error("Cannot query pgvector with non-finite embedding values")
	return `[${vector.join(",")}]`
}

export function parsePgVector(value: unknown): Float32Array | null {
	if (typeof value !== "string") return null
	const trimmed = value.trim()
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null
	const body = trimmed.slice(1, -1).trim()
	if (!body) return null
	const numbers = body.split(",").map((part) => Number(part.trim()))
	if (numbers.some((number) => !Number.isFinite(number))) return null
	return new Float32Array(numbers)
}

export function lemmatizeForSearch(content: string): string {
	return content
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
}

export function isMissingPgvectorStore(error: unknown): boolean {
	return isRecord(error) && (error.code === "42P01" || error.code === "3D000")
}

export function compactUndefined<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => compactUndefined(item)) as T
	if (!isRecord(value)) return value
	const cleaned: Record<string, unknown> = {}
	for (const [key, child] of Object.entries(value)) {
		if (child !== undefined) cleaned[key] = compactUndefined(child)
	}
	return cleaned as T
}

function normalizedSimilarity(value: unknown): number {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN
	if (!Number.isFinite(parsed)) return 0
	return clampNumber(parsed, 0, 1)
}

const PGVECTOR_PAYLOAD_INTERNAL_KEYS = new Set([
	"user_id",
	"agent_id",
	"run_id",
	"hash",
	"data",
	"createdAt",
	"updatedAt",
	"textLemmatized",
	"attributedTo",
])
