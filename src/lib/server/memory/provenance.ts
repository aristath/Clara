import type { MemoryMetadata, MemoryProvenance, MemoryStoreInput } from "./store"

const STRING_FIELDS = [
	"source",
	"sourceUrl",
	"sourceFile",
	"sourceMessageId",
	"sourceRunId",
	"sourceTool",
	"observedAt",
	"verifiedAt",
	"domain",
	"supersededBy",
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function optionalTrimmedString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function clampConfidence(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined
	return Math.max(0, Math.min(1, value))
}

export function normalizeMemoryProvenance(value: unknown): MemoryProvenance | undefined {
	if (!isRecord(value)) return undefined
	const provenance: MemoryProvenance = {}
	for (const field of STRING_FIELDS) {
		const normalized = optionalTrimmedString(value[field])
		if (normalized) provenance[field] = normalized
	}
	const confidence = clampConfidence(value.confidence)
	if (confidence !== undefined) provenance.confidence = confidence
	return Object.keys(provenance).length > 0 ? provenance : undefined
}

export function normalizeMemoryStoreMetadata(input: MemoryStoreInput): MemoryMetadata | undefined {
	const metadata: MemoryMetadata = { ...(input.metadata ?? {}) }
	delete metadata.primary_sector
	delete metadata.sector
	const provenance = normalizeMemoryProvenance(metadata.provenance)
	if (provenance) metadata.provenance = provenance
	else delete metadata.provenance
	const tags = uniqueStrings([
		...normalizeTags(metadata.tags),
		...(input.tags ?? []),
	])
	if (tags.length > 0) metadata.tags = tags
	else delete metadata.tags
	return Object.keys(metadata).length > 0 ? metadata : undefined
}

function normalizeTags(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	return value.flatMap((item) => optionalTrimmedString(item) ?? [])
}

function uniqueStrings(values: string[]): string[] {
	return [...new Set(values.map((value) => value.trim()).filter(Boolean))]
}
