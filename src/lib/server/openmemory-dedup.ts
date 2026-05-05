import type { Settings } from "./settings"
import {
	queryOpenMemoryRecords,
	reinforceOpenMemoryRecord,
	storeOpenMemoryRecord,
	type OpenMemoryRecord,
	type OpenMemoryStoreResult,
} from "./openmemory"

export interface OpenMemoryDedupCandidate {
	id: string
	content: string
	score: number | null
	primary_sector: string
}

export interface OpenMemoryDedupResult {
	action: "stored" | "reinforced" | "skipped"
	status: "stored" | "duplicate" | "search_failed"
	query: string
	candidateCount: number
	duplicateId?: string
	stored?: OpenMemoryStoreResult
	reason: string
	error?: string
	candidates: OpenMemoryDedupCandidate[]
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
	return normalizeOpenMemoryContent(content)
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

export function normalizeOpenMemoryContent(content: string): string {
	return stripLeadingDate(content)
		.toLowerCase()
		.replace(/https?:\/\/\S+/g, " ")
		.replace(/[^a-z0-9]+/g, " ")
		.replace(/\b(the|and|or|a|an|of|to|in|for|with|on|by|from|as|is|are|was|were)\b/g, " ")
		.replace(/\s+/g, " ")
		.trim()
}

export function deriveOpenMemoryDedupQuery(content: string): string {
	const withoutDate = stripLeadingDate(content)
	const parts = withoutDate.split("|").map((part) => compactWhitespace(part)).filter(Boolean)
	if (parts.length >= 3) {
		return firstWords([parts[0], parts[1], parts.slice(2).join(" ")].join(" "), 24)
	}
	return firstWords(withoutDate, 24)
}

export function formatOpenMemoryDedupCandidates(records: OpenMemoryRecord[]): OpenMemoryDedupCandidate[] {
	return records.map((record) => ({
		id: record.id,
		content: truncateContent(record.content),
		score: typeof record.score === "number" ? record.score : null,
		primary_sector: record.primary_sector,
	}))
}

export function findDeterministicOpenMemoryDuplicate(
	content: string,
	candidates: OpenMemoryDedupCandidate[],
): DuplicateMatch | null {
	const normalized = normalizeOpenMemoryContent(content)
	if (!normalized) return null
	const contentWords = words(content)
	for (const candidate of candidates) {
		const candidateNormalized = normalizeOpenMemoryContent(candidate.content)
		if (candidateNormalized === normalized) {
			return { id: candidate.id, reason: "exact normalized content match" }
		}
		const similarity = jaccard(contentWords, words(candidate.content))
		if ((candidate.score ?? 0) >= 0.98 && similarity >= 0.9) {
			return {
				id: candidate.id,
				reason: `high semantic score with near-identical text (score=${candidate.score?.toFixed(3)}, jaccard=${similarity.toFixed(3)})`,
			}
		}
	}
	return null
}

export async function dedupStoreOpenMemoryRecord(
	settings: Settings,
	content: string,
	opts: { limit?: number; boost?: number; tags?: string[]; metadata?: Record<string, unknown>; userId?: string } = {},
): Promise<OpenMemoryDedupResult> {
	const memory = compactWhitespace(content)
	if (!memory) throw new Error("OpenMemory memory content is required")
	const query = deriveOpenMemoryDedupQuery(memory)
	let records: OpenMemoryRecord[]
	let candidates: OpenMemoryDedupCandidate[]
	try {
		records = await queryOpenMemoryRecords(settings, query, {
			limit: opts.limit ?? 5,
			timeoutMs: 5_000,
		})
		candidates = formatOpenMemoryDedupCandidates(records)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		return {
			action: "skipped",
			status: "search_failed",
			query,
			candidateCount: 0,
			reason: "OpenMemory duplicate search failed; skipped store so this can be retried later.",
			error: message,
			candidates: [],
		}
	}

	const duplicate = findDeterministicOpenMemoryDuplicate(memory, records.map((record) => ({
		id: record.id,
		content: record.content,
		score: typeof record.score === "number" ? record.score : null,
		primary_sector: record.primary_sector,
	})))
	if (duplicate) {
		await reinforceOpenMemoryRecord(settings, duplicate.id, opts.boost ?? 0.05)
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

	const stored = await storeOpenMemoryRecord(settings, {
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
