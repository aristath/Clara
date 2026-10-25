import type { MemoryMetadataFilters, MemorySearchMatch, MemoryStore, MemoryStoreResult } from "./store"

const DEFAULT_DUPLICATE_SIMILARITY = 0.96

export interface MemoryDedupCandidate {
	id: string
	content: string
	relevance: number | null
	similarity: number | null
}

export interface MemoryDedupResult {
	action: "stored" | "reinforced" | "skipped"
	status: "stored" | "duplicate" | "search_failed"
	query: string
	candidateCount: number
	duplicateId?: string
	stored?: MemoryStoreResult
	reason: string
	error?: string
	candidates: MemoryDedupCandidate[]
}

interface DuplicateMatch {
	id: string
	reason: string
}

function stripLeadingDate(content: string): string {
	return content.replace(/^\s*\d{4}-\d{2}-\d{2}\s*\|\s*/, "")
}

function compactWhitespace(content: string): string {
	return content.replace(/\s+/g, " ").trim()
}

function truncateContent(content: string, limit = 600): string {
	const compact = compactWhitespace(content)
	return compact.length <= limit ? compact : `${compact.slice(0, limit).trimEnd()}...`
}

function firstWords(content: string, limit: number): string {
	return compactWhitespace(content).split(" ").filter(Boolean).slice(0, limit).join(" ")
}

function clampSimilarity(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null
	return Math.max(0, Math.min(1, value))
}

function duplicateSimilarityThreshold(store: MemoryStore, explicit?: number): number {
	return (
		clampSimilarity(explicit) ??
		clampSimilarity(store.diagnostics().duplicateThreshold) ??
		DEFAULT_DUPLICATE_SIMILARITY
	)
}

export function normalizeMemoryContent(content: string): string {
	return stripLeadingDate(content)
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.replace(/\s+/g, " ")
		.trim()
}

export function deriveMemoryDedupQuery(content: string): string {
	const withoutDate = stripLeadingDate(content)
	const parts = withoutDate
		.split("|")
		.map((part) => compactWhitespace(part))
		.filter(Boolean)
	if (parts.length >= 3) {
		return firstWords([parts[0], parts[1], parts.slice(2).join(" ")].join(" "), 24)
	}
	return firstWords(withoutDate, 24)
}

export function formatMemoryDedupCandidates(records: MemorySearchMatch[]): MemoryDedupCandidate[] {
	return records.map((record) => ({
		id: record.id,
		content: truncateContent(record.content),
		relevance: typeof record.relevance === "number" ? record.relevance : null,
		similarity: typeof record.similarity === "number" ? record.similarity : null,
	}))
}

export function findDeterministicMemoryDuplicate(
	content: string,
	candidates: MemoryDedupCandidate[],
	minSimilarity = DEFAULT_DUPLICATE_SIMILARITY,
): DuplicateMatch | null {
	const normalized = normalizeMemoryContent(content)
	if (!normalized) return null
	const threshold = clampSimilarity(minSimilarity) ?? DEFAULT_DUPLICATE_SIMILARITY
	for (const candidate of candidates) {
		const candidateNormalized = normalizeMemoryContent(candidate.content)
		if (candidateNormalized === normalized) {
			return { id: candidate.id, reason: "exact normalized content match" }
		}
		if ((candidate.similarity ?? 0) >= threshold) {
			return {
				id: candidate.id,
				reason: `high semantic similarity (similarity=${candidate.similarity?.toFixed(3)})`,
			}
		}
	}
	return null
}

export async function dedupStoreMemoryRecord(
	store: MemoryStore,
	content: string,
	opts: {
		limit?: number
		boost?: number
		tags?: string[]
		metadata?: Record<string, unknown>
		minSimilarity?: number
		dedupFilters?: MemoryMetadataFilters
	} = {},
): Promise<MemoryDedupResult> {
	if (store.backend === "markdown") {
		if (!content.trim()) throw new Error("Memory content is required")
		const stored = await store.store({ content, tags: opts.tags, metadata: opts.metadata })
		return {
			action: "stored",
			status: "stored",
			query: deriveMemoryDedupQuery(content),
			candidateCount: 0,
			stored,
			candidates: [],
			reason: "Stored durably; the background consolidation pipeline handles duplicates.",
		}
	}
	const memory = compactWhitespace(content)
	if (!memory) throw new Error("Memory content is required")
	const query = deriveMemoryDedupQuery(memory)
	const minSimilarity = duplicateSimilarityThreshold(store, opts.minSimilarity)
	let records: MemorySearchMatch[]
	let candidates: MemoryDedupCandidate[]
	try {
		records = await store.searchSimilar(query, {
			limit: opts.limit ?? 5,
			minSimilarity,
			timeoutMs: 5_000,
			filters: opts.dedupFilters ?? dedupMetadataFilters(opts.metadata),
		})
		candidates = formatMemoryDedupCandidates(records)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		return {
			action: "skipped",
			status: "search_failed",
			query,
			candidateCount: 0,
			reason: "Memory duplicate search failed; skipped store so this can be retried later.",
			error: message,
			candidates: [],
		}
	}

	const duplicate = findDeterministicMemoryDuplicate(
		memory,
		records.map((record) => ({
			id: record.id,
			content: record.content,
			relevance: typeof record.relevance === "number" ? record.relevance : null,
			similarity: typeof record.similarity === "number" ? record.similarity : null,
		})),
		minSimilarity,
	)
	if (duplicate) {
		await store.reinforce(duplicate.id, opts.boost ?? 0.05)
		return {
			action: "reinforced",
			status: "duplicate",
			query,
			candidateCount: candidates.length,
			duplicateId: duplicate.id,
			reason: duplicate.reason,
			candidates,
		}
	}

	const stored = await store.store({
		content: memory,
		tags: opts.tags,
		metadata: opts.metadata,
	})
	return {
		action: "stored",
		status: "stored",
		query,
		candidateCount: candidates.length,
		stored,
		reason: "No high-confidence duplicate found.",
		candidates,
	}
}

function dedupMetadataFilters(metadata: Record<string, unknown> | undefined): MemoryMetadataFilters | undefined {
	if (!metadata) return undefined
	const filters: MemoryMetadataFilters = {}
	const domain = trimmedString(metadata.domain)
	const symbol = trimmedString(metadata.symbol)
	const kind = trimmedString(metadata.kind)
	const theme = trimmedString(metadata.theme)
	if (domain) filters.domain = domain
	if (symbol) {
		filters.symbol = symbol
	} else {
		if (kind) filters.kind = kind
		if (theme) filters.theme = theme
	}
	return Object.keys(filters).length > 0 ? filters : undefined
}

function trimmedString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined
}
