import type { MemoryOriginalAccount, MemoryTaxonomies } from "@clara/shared"

export interface MemoryRecord {
	hash?: string
	id: string
	content: string
	title?: string
	kind?: string
	taxonomies?: MemoryTaxonomies
	sources?: Record<string, unknown>[]
	originalAccounts?: MemoryOriginalAccount[]
	tags?: unknown
	metadata?: unknown
	created_at?: number | null
	updated_at?: number | null
	last_seen_at?: number | null
	salience?: number | null
	decay_lambda?: number | null
	version?: number | null
}

export interface MemorySearchMatch extends MemoryRecord {
	/**
	 * Backend ranking score for context injection and display. It is not
	 * guaranteed to be cosine similarity and may be outside 0..1.
	 */
	relevance: number | null
	/**
	 * Normalized semantic similarity in [0, 1]. Only this field is eligible for
	 * deterministic semantic deduplication thresholds.
	 */
	similarity: number | null
}

export interface MemoryStats {
	totalMemories: number
	recentMemories: number
	avgSalience?: string
	decayStats?: {
		total: number
		avgLambda: string
		minSalience: string
		maxSalience: string
	}
	system?: {
		memoryUsage?: number
		heapUsed?: number
		heapTotal?: number
		uptime?: { seconds: number; days: number; hours: number }
	}
	config?: Record<string, unknown>
	source: string
}

export interface MemoryProvenance {
	source?: string
	sourceUrl?: string
	sourceFile?: string
	sourceMessageId?: string
	sourceRunId?: string
	sourceTool?: string
	observedAt?: string
	verifiedAt?: string
	confidence?: number
	domain?: string
	supersededBy?: string
}

export type MemoryMetadata = Record<string, unknown>

export type MemoryMetadataFilters = Record<string, string | string[] | undefined>

export interface MemoryStoreInput {
	title?: string
	kind?: string
	taxonomies?: MemoryTaxonomies
	originalAccount?: string | null
	content: string
	tags?: string[]
	metadata?: MemoryMetadata
}

export interface MemoryStoreUpdateInput {
	expectedHash?: string
	title?: string
	kind?: string
	taxonomies?: MemoryTaxonomies
	originalAccount?: string | null
	content?: string
	tags?: string[]
	metadata?: MemoryMetadata
	replaceMetadata?: boolean
}

export interface MemoryStoreResult {
	id: string
	content?: string
	user_id?: string | null
}

export interface MemoryListOptions {
	query?: string
	filters?: MemoryMetadataFilters
	limit?: number
	offset?: number
}

export type MemoryIdQueryOperator =
	| "eq"
	| "ne"
	| "contains"
	| "starts_with"
	| "ends_with"
	| "gt"
	| "gte"
	| "lt"
	| "lte"
	| "exists"
	| "not_exists"
	| "in"
	| "not_in"

export interface MemoryIdQueryWhere {
	field: string
	op: MemoryIdQueryOperator
	value?: string | number | boolean | (string | number | boolean)[]
}

export interface MemoryIdQuerySort {
	field: string
	direction?: "asc" | "desc"
}

export interface MemoryIdQueryOptions {
	text?: string
	textFields?: string[]
	tagsAll?: string[]
	tagsAny?: string[]
	tagsNone?: string[]
	where?: MemoryIdQueryWhere[]
	dateField?: string
	dateFrom?: string
	dateTo?: string
	sort?: MemoryIdQuerySort[]
	limit?: number
	offset?: number
}

export interface MemorySearchOptions {
	vectors?: string[]
	/** Automatic recall must not interpret lexical fallback scores as semantic relevance. */
	requireSemantic?: boolean
	limit?: number
	timeoutMs?: number
	filters?: MemoryMetadataFilters
	minSimilarity?: number
}

export interface MemoryListResult {
	items: MemoryRecord[]
	total: number
	source: string
}

export interface MemoryStoreDiagnostics {
	backend: string
	baseUrl?: string
	dbPath?: string
	duplicateThreshold?: number
}

export interface MemoryStore {
	readonly backend: string
	stats(): Promise<MemoryStats>
	list(options: MemoryListOptions): Promise<MemoryListResult>
	search(query: string, options?: MemorySearchOptions): Promise<MemorySearchMatch[]>
	/**
	 * Search for semantically similar records. Backends should set
	 * MemorySearchMatch.similarity only when they can return normalized
	 * [0, 1] semantic similarity for the match.
	 */
	searchSimilar(query: string, options?: MemorySearchOptions): Promise<MemorySearchMatch[]>
	queryIds?(options: MemoryIdQueryOptions): Promise<string[]>
	store(input: MemoryStoreInput): Promise<MemoryStoreResult>
	update(id: string, input: MemoryStoreUpdateInput): Promise<MemoryRecord | null>
	get(id: string): Promise<MemoryRecord | null>
	reinforce(id: string, boost?: number): Promise<void>
	delete(id: string): Promise<void>
	diagnostics(): MemoryStoreDiagnostics
	/**
	 * Pick a set of random memory records for use in autonomy context.
	 * Backends should return records suitable for seed content selection.
	 */
	pickRandomSeeds?(limit: number, options?: { userId?: string }): Promise<MemoryRecord[]>
	/**
	 * Release any persistent resources held by this store (e.g. cached
	 * connections). Called when the store is being orphaned from a cache or
	 * during explicit shutdown. Implementations must be idempotent.
	 */
	dispose?(): Promise<void>
}
