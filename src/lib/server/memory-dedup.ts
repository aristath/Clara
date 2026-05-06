import type { MemorySearchMatch, MemoryStore, MemoryStoreResult } from "./memory-store"

const DEFAULT_DUPLICATE_SIMILARITY = 0.9

export interface MemoryDedupCandidate {
	id: string
	content: string
	relevance: number | null
	similarity: number | null
	primary_sector?: string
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

function words(content: string): string[] {
	return normalizeMemoryContent(content)
		.split(" ")
		.filter((word) => word.length > 2)
}

function jaccard(a: string[], b: string[]): number {
	const aa = new Set(a)
	const bb = new Set(b)
	if (aa.size === 0 && bb.size === 0) return 1
	let intersection = 0
	for (const item of aa) if (bb.has(item)) intersection++
	const union = new Set([...aa, ...bb]).size
	return union > 0 ? intersection / union : 0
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
		clampSimilarity(explicit)
		?? clampSimilarity(store.diagnostics().duplicateThreshold)
		?? DEFAULT_DUPLICATE_SIMILARITY
	)
}

export function normalizeMemoryContent(content: string): string {
	return stripLeadingDate(content)
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[^a-z0-9]+/g, " ")
		.replace(/\b(the|and|or|a|an|of|to|in|for|with|on|by|from|as|is|are|was|were)\b/g, " ")
		.replace(/\s+/g, " ")
		.trim()
}

export function deriveMemoryDedupQuery(content: string): string {
	const withoutDate = stripLeadingDate(content)
	const parts = withoutDate.split("|").map((part) => compactWhitespace(part)).filter(Boolean)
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
		primary_sector: record.primary_sector,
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
	const contentWords = words(content)
	for (const candidate of candidates) {
		const candidateNormalized = normalizeMemoryContent(candidate.content)
		if (candidateNormalized === normalized) {
			return { id: candidate.id, reason: "exact normalized content match" }
		}
		const textOverlap = jaccard(contentWords, words(candidate.content))
		if ((candidate.similarity ?? 0) >= threshold) {
			return {
				id: candidate.id,
				reason: `high semantic similarity (similarity=${candidate.similarity?.toFixed(3)}, text_overlap=${textOverlap.toFixed(3)})`,
			}
		}
	}
	return null
}

export async function dedupStoreMemoryRecord(
	store: MemoryStore,
	content: string,
	opts: { limit?: number; boost?: number; tags?: string[]; metadata?: Record<string, unknown>; userId?: string; minSimilarity?: number } = {},
): Promise<MemoryDedupResult> {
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

	const duplicate = findDeterministicMemoryDuplicate(memory, records.map((record) => ({
		id: record.id,
		content: record.content,
		relevance: typeof record.relevance === "number" ? record.relevance : null,
		similarity: typeof record.similarity === "number" ? record.similarity : null,
		primary_sector: record.primary_sector,
	})), minSimilarity)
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
		userId: opts.userId,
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
