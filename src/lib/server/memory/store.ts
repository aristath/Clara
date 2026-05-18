export interface MemoryRecord {
	id: string
	content: string
	tags?: unknown
	metadata?: unknown
	created_at?: number | null
	updated_at?: number | null
	last_seen_at?: number | null
	primary_sector?: string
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
	sectorCounts?: Record<string, number>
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

export interface MemoryProjectionPoint {
	id: string
	content: string
	primary_sector: string
	tags: unknown
	created_at: number | null
	updated_at: number | null
	last_seen_at: number | null
	salience: number | null
	x: number
	y: number
	neighbors: Array<{ id: string; score: number }>
}

export interface MemoryProjection {
	items: MemoryProjectionPoint[]
	source: string
	method: string
	dimensions: number
	generatedAt: number
	cacheKey: string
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

export interface MemoryMetadataFilters {
	domain?: string
	symbol?: string
	kind?: string
	theme?: string
	tags?: string[]
}

export interface MemoryStoreInput {
	content: string
	tags?: string[]
	metadata?: MemoryMetadata
}

export interface MemoryStoreUpdateInput {
	content?: string
	tags?: string[]
	metadata?: MemoryMetadata
}

export interface MemoryStoreResult {
	id: string
	content?: string
	primary_sector?: string
	sectors?: string[]
	user_id?: string | null
}

export interface MemoryListOptions {
	query?: string
	sector?: string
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
	value?: string | number | boolean | Array<string | number | boolean>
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
	limit?: number
	timeoutMs?: number
	sector?: string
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
	projection?(): MemoryProjection | Promise<MemoryProjection>
	diagnostics(): MemoryStoreDiagnostics
	/**
	 * Release any persistent resources held by this store (e.g. cached
	 * connections). Called when the store is being orphaned from a cache or
	 * during explicit shutdown. Implementations must be idempotent.
	 */
	dispose?(): Promise<void>
}
