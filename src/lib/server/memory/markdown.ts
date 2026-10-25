import { createMemoryRecord, patchMemoryRecord, memoryText } from "./records"
import type { Settings } from "$lib/types/settings"
import { randomInt } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { originalAccounts } from "./user-history"
import { normalizeMem0Config } from "./mem0/config"
import { clampInt, isRecord, numberField } from "./mem0/utils"
import { markdownMemoryEngine } from "./markdown-config"
import {
	MemoryEngineError,
	type EngineDocument,
	type EngineQuery,
	type MarkdownRecord,
	type MemoryValue,
} from "./markdown-engine"
import { normalizeMemoryStoreMetadata } from "./provenance"
import { queryCompatibleIds } from "./markdown-query"
import type {
	MemoryStore,
	MemoryStoreInput,
	MemoryStoreUpdateInput,
	MemoryRecord,
	MemoryListOptions,
	MemorySearchOptions,
	MemoryMetadataFilters,
	MemoryIdQueryOptions,
} from "./store"

/** Adapter for Clara's existing API/UI, recall, deduplication and autonomy callers. */
export class MarkdownMemoryStore implements MemoryStore {
	readonly backend = "markdown"
	readonly engine
	private readonly config
	constructor(settings: Settings) {
		this.config = normalizeMem0Config(settings)
		this.engine = markdownMemoryEngine(settings)
	}

	async stats() {
		const stats = await this.engine.run("stats", undefined)
		const hits = await this.engine.run("query", {
			sort: [{ field: "created_at", desc: true }],
			limit: stats.records || 1,
		})
		const cutoff = Date.now() - 86_400_000
		// Full reads are only required here for the existing UI's recent-record count.
		const documents = await this.documents(hits.items.map((hit) => hit.id))
		return {
			totalMemories: stats.records,
			recentMemories: documents.filter((d) => Date.parse(d.record.created_at) > cutoff).length,
			source: this.backend,
		}
	}

	async list(options: MemoryListOptions) {
		const query = await metadataQuery(this.engine, options.filters)
		if (!query) return { items: [], total: 0, source: this.backend }
		query.text = options.query?.trim()
		query.limit = clampInt(options.limit, 1, 100, 25)
		query.offset = clampInt(options.offset, 0, Number.MAX_SAFE_INTEGER, 0)
		query.sort = [{ field: "created_at", desc: true }]
		const result = await this.engine.run("query", query)
		const documents = await this.documents(result.items.map((hit) => hit.id))
		return { items: documents.map(publicRecord), total: result.total, source: this.backend }
	}

	async search(text: string, options: MemorySearchOptions = {}) {
		if (!text.trim()) return []
		const filter = await metadataQuery(this.engine, options.filters)
		if (!filter) return []
		const results = await this.engine.run(
			"search",
			{
				text,
				vectors: options.vectors,
				mode: "semantic",
				filter,
				limit: clampInt(options.limit, 1, 100, 5),
				min_similarity: options.minSimilarity,
			},
			{ timeoutMs: options.timeoutMs },
		)
		if (options.requireSemantic && results.mode !== "semantic")
			throw new Error("Semantic memory recall unavailable")
		if (results.degraded?.length) console.warn(`Markdown memory search degraded: ${results.degraded.join("; ")}`)
		const documents = new Map(
			(await this.documents(results.items.map((hit) => hit.id))).map((doc) => [
				doc.requested_id ?? doc.record.id,
				doc,
			]),
		)
		return results.items.flatMap((hit) => {
			const document = documents.get(hit.id)
			return document
				? [
						{
							...publicRecord(document),
							// Native JSON omits a float score of zero. Semantic hits still have a valid zero similarity.
							relevance: hit.score ?? (results.mode === "semantic" ? 0 : null),
							similarity: results.mode === "semantic" ? Math.max(0, Math.min(1, hit.score ?? 0)) : null,
						},
					]
				: []
		})
	}

	searchSimilar(text: string, options?: MemorySearchOptions) {
		return this.search(text, options)
	}

	async store(input: MemoryStoreInput) {
		if (!input.content.trim()) throw new Error("Memory content is required")
		const record = recordFields(input)
		const receipt = await createMemoryRecord(
			this.engine,
			record,
			input.originalAccount === undefined ? {} : { original_account: input.originalAccount },
		)
		return { ...receipt, content: input.content, user_id: this.config.userId }
	}

	async get(id: string) {
		const document = await this.document(id)
		return document ? publicRecord(document) : null
	}

	async update(id: string, input: MemoryStoreUpdateInput) {
		const document = await this.document(id)
		if (!document) return null
		if (input.expectedHash !== undefined && input.expectedHash !== document.hash)
			throw new MemoryEngineError("Memory changed: read it again before writing", "conflict")
		const current = publicRecord(document)
		const content = input.content ?? current.content
		if (!content.trim()) throw new Error("Memory content is required")
		const metadata = input.replaceMetadata
			? { ...input.metadata }
			: { ...(current.metadata as Record<string, unknown>), ...input.metadata }
		if (input.tags !== undefined) metadata.tags = input.tags
		const fields = recordFields({ content, metadata })
		let taxonomies: Record<string, MemoryValue[]> = input.replaceMetadata ? {} : { ...document.record.taxonomies }
		const opaque: Record<string, unknown> = input.replaceMetadata
			? {}
			: { ...(isRecord(document.record.extra?.metadata) ? document.record.extra.metadata : {}) }
		const keys = input.replaceMetadata
			? Object.keys(metadata)
			: [...Object.keys(input.metadata ?? {}), ...(input.tags === undefined ? [] : ["tags"])]
		for (const key of keys) {
			delete taxonomies[key]
			delete opaque[key]
			const previous = document.record.taxonomies?.[key]
			const preserved = key !== "memory_type" && previous && preserveTypedValues(key, metadata[key], previous)
			if (preserved) taxonomies[key] = preserved
			else if (fields.taxonomies?.[key]) taxonomies[key] = fields.taxonomies[key]
			else if (isRecord(fields.extra?.metadata) && Object.hasOwn(fields.extra.metadata, key))
				opaque[key] = fields.extra.metadata[key]
		}
		if (input.taxonomies !== undefined) taxonomies = structuredClone(input.taxonomies)
		if (input.tags !== undefined) {
			if (input.tags.length) taxonomies.tags = input.tags.map((text) => ({ type: "text", text }))
			else delete taxonomies.tags
		}
		await patchMemoryRecord(
			this.engine,
			id,
			document.hash,
			{
				body: content,
				...(input.title === undefined ? {} : { title: input.title }),
				...(input.kind === undefined ? {} : { kind: input.kind }),
				taxonomies: {
					...Object.fromEntries(Object.keys(document.record.taxonomies ?? {}).map((key) => [key, null])),
					...taxonomies,
				},
			},
			{
				replaceMetadata: opaque,
				...(input.originalAccount === undefined
					? {}
					: { evidence: { original_account: input.originalAccount } }),
			},
		)
		return this.get(id)
	}

	async reinforce(id: string, boost = 0.05) {
		const document = await this.document(id)
		if (!document) return
		const memory = publicRecord(document)
		await this.engine.run("patch", {
			id,
			expected_hash: document.hash,
			changes: {
				taxonomies: {
					salience: [
						{
							type: "number",
							number: Math.max(0, Math.min(1, (numberField(memory.salience) ?? 0) + boost)),
						},
					],
					last_seen_at: [{ type: "text", text: new Date().toISOString() }],
				},
			},
		})
	}

	async delete(id: string) {
		const document = await this.document(id)
		if (document) await this.engine.run("delete", { id, expected_hash: document.hash })
	}

	async queryIds(options: MemoryIdQueryOptions) {
		return queryCompatibleIds(this.engine, options)
	}

	async pickRandomSeeds(limit: number, options?: { userId?: string }) {
		if (options?.userId && options.userId !== this.config.userId) return []
		const result = await this.engine.run("query", { limit: Number.MAX_SAFE_INTEGER })
		const ids = result.items.map((hit) => hit.id)
		for (let i = ids.length - 1; i > 0; i--) {
			const j = randomInt(i + 1)
			;[ids[i], ids[j]] = [ids[j], ids[i]]
		}
		return (await this.documents(ids.slice(0, Math.max(0, Math.trunc(limit))))).map(publicRecord)
	}

	diagnostics() {
		return { backend: this.backend, dbPath: this.engine.root, duplicateThreshold: this.config.duplicateThreshold }
	}

	private async document(id: string) {
		try {
			return await this.engine.run("get", { id })
		} catch (error) {
			if (error instanceof MemoryEngineError && error.code === "not_found") return null
			throw error
		}
	}
	private async documents(ids: string[]) {
		return ids.length ? (await this.engine.run("get-many", { ids })).items : []
	}
}

export function metadataValue(value: unknown): MemoryValue | undefined {
	if (typeof value === "string") return { type: "text", text: value }
	if (typeof value === "number" && Number.isFinite(value)) return { type: "number", number: value }
	if (typeof value === "boolean") return { type: "boolean", boolean: value }
	if (Array.isArray(value)) {
		const items = value.map(metadataValue)
		if (items.every((item): item is MemoryValue => item !== undefined)) return { type: "list", items }
	}
	return undefined
}

function taxonomyData(name: string, values: MemoryValue[]): unknown {
	return name === "tags" || values.length !== 1 ? values.map(valueData) : valueData(values[0])
}

/** JSON editors project native values for readability; retain their types on a round trip. */
function preserveTypedValues(name: string, data: unknown, previous: MemoryValue[]): MemoryValue[] | undefined {
	if (isDeepStrictEqual(data, taxonomyData(name, previous))) return structuredClone(previous)
	const convert = (data: unknown, value: MemoryValue): MemoryValue | undefined => {
		if (value.type === "reference" && typeof data === "string") return { type: "reference", ref: data }
		if (value.type === "time" && isRecord(data)) return { type: "time", time: data }
		if (value.type === "list" && Array.isArray(data)) {
			const items = data.map((item, index) =>
				value.items?.[index] ? (convert(item, value.items[index]) ?? metadataValue(item)) : metadataValue(item),
			)
			if (items.every((item): item is MemoryValue => item !== undefined)) return { type: "list", items }
		}
		return metadataValue(data)
	}
	const single = previous.length === 1 && name !== "tags"
	if (Array.isArray(data) && !(single && previous[0].type === "list")) {
		const homogeneous = previous.length > 0 && previous.every((value) => value.type === previous[0].type)
		const values = data.map((item, index) => {
			const shape = previous[index] ?? (homogeneous ? previous[0] : undefined)
			return shape ? convert(item, shape) : metadataValue(item)
		})
		if (values.every((value): value is MemoryValue => value !== undefined)) return values
	}
	if (single) {
		const value = convert(data, previous[0])
		return value ? [value] : undefined
	}
	return undefined
}

function valueData(value: MemoryValue): unknown {
	switch (value.type) {
		case "text":
			return value.text ?? ""
		case "number":
			return value.number
		case "boolean":
			return value.boolean
		case "reference":
			return value.ref
		case "time":
			return value.time
		case "list":
			return (value.items ?? []).map(valueData)
	}
}

export function publicRecord(document: EngineDocument): MemoryRecord {
	const record = document.record
	const metadata = Object.fromEntries(
		Object.entries(record.taxonomies ?? {}).map(([name, values]) => [name, taxonomyData(name, values)]),
	)
	const combined = { ...(isRecord(record.extra?.metadata) ? record.extra.metadata : {}), ...metadata }
	return {
		id: record.id,
		hash: document.hash,
		title: record.title,
		kind: record.kind,
		taxonomies: record.taxonomies ?? {},
		sources: record.sources ?? [],
		originalAccounts: originalAccounts(record.body ?? "", record.sources),
		content: memoryText(record),
		tags: combined.tags ?? null,
		metadata: combined,
		created_at: Date.parse(record.created_at),
		updated_at: Date.parse(record.updated_at),
		last_seen_at: typeof combined.last_seen_at === "string" ? Date.parse(combined.last_seen_at) : null,
		salience: numberField(combined.salience),
		decay_lambda: numberField(combined.decay_lambda),
		version: numberField(combined.version),
	}
}

function recordFields(input: MemoryStoreInput): MarkdownRecord {
	const metadata = normalizeMemoryStoreMetadata(input) ?? {}
	const taxonomies: Record<string, MemoryValue[]> = {},
		opaque: Record<string, unknown> = {}
	for (const [key, data] of Object.entries(metadata)) {
		const value = metadataValue(data)
		if (
			(key === "tags" || key === "memory_type") &&
			Array.isArray(data) &&
			data.every((item) => typeof item === "string")
		)
			taxonomies[key] = data.map((text) => ({ type: "text", text: String(text) }))
		else if (value !== undefined) taxonomies[key] = [value]
		else opaque[key] = data
	}
	return {
		...(input.title ? { title: input.title } : {}),
		...(input.kind === undefined ? {} : { kind: input.kind }),
		body: input.content,
		taxonomies: { ...taxonomies, ...input.taxonomies },
		extra: { metadata: opaque },
	}
}

export async function metadataQuery(
	engine: MarkdownMemoryStore["engine"],
	filters?: MemoryMetadataFilters,
): Promise<EngineQuery | null> {
	const all: NonNullable<EngineQuery["all"]> = []
	const groups: NonNullable<EngineQuery["any"]>[] = []
	const scope: Pick<EngineQuery, "kind" | "ids"> = {}
	const kindFilter = filters?.kind
	if (kindFilter) {
		const terms = (Array.isArray(kindFilter) ? kindFilter : [kindFilter])
			.flatMap((value) => value.split(","))
			.map((value) => value.trim())
			.filter(Boolean)
		const included = terms.filter((value) => !value.startsWith("!"))
		const excluded = terms.filter((value) => value.startsWith("!")).map((value) => value.slice(1))
		if (included.length === 1) scope.kind = included[0]
		if (included.length > 1 || excluded.length) {
			const candidates = await engine.run("query", { ...scope, limit: Number.MAX_SAFE_INTEGER })
			scope.ids = candidates.items
				.filter(
					(hit) =>
						(!included.length || included.includes(hit.kind ?? "")) && !excluded.includes(hit.kind ?? ""),
				)
				.map((hit) => hit.id)
			if (!scope.ids.length) return null
		}
	}
	for (const [taxonomy, value] of Object.entries(filters ?? {})) {
		if (taxonomy === "user_id" || taxonomy === "kind") continue
		if (taxonomy === "tags" && Array.isArray(value)) {
			for (const text of value) all.push({ taxonomy, op: "eq", value: { type: "text", text } })
		} else if (typeof value === "string") {
			const includes = value
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
			for (const term of includes.filter((s) => s.startsWith("!")))
				all.push({ taxonomy, op: "ne", value: { type: "text", text: term.slice(1) } })
			const positive = includes.filter((s) => !s.startsWith("!"))
			if (positive.length === 1) all.push({ taxonomy, op: "eq", value: { type: "text", text: positive[0] } })
			else if (positive.length > 1) {
				groups.push(positive.map((text) => ({ taxonomy, op: "eq", value: { type: "text", text } })))
			}
		}
	}
	if (groups.length <= 1) return { ...scope, all, any: groups[0] }
	let ids: Set<string> | undefined = scope.ids ? new Set(scope.ids) : undefined
	for (const any of groups) {
		const result = await engine.run("query", {
			...scope,
			all,
			any,
			ids: ids ? [...ids] : undefined,
			limit: Number.MAX_SAFE_INTEGER,
		})
		ids = new Set(result.items.map((hit) => hit.id))
		if (!ids.size) return null
	}
	return { ...scope, ids: [...ids!] }
}
