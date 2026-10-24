import { createHash } from "node:crypto"
import { join } from "node:path"
import { constants, openSync, closeSync, fsyncSync } from "node:fs"
import type { FileChatStore } from "../chat/file-store"
import { prepareAccounts, type SourceSelection } from "./accounts"
import { resolveContextSources, validateContextSources } from "./source-context"
import { memoryBody, standaloneMemory, replaceMemoryText, validateStandalone, originalAccounts } from "./user-history"
import type { OriginalAccount } from "./accounts"
import { memoryId } from "./identity"
import { MemoryEngineError, type MarkdownMemoryEngine, type MarkdownRecord, type MemoryValue } from "./markdown-engine"

export interface MemoryEvidence {
	source_messages?: SourceSelection[]
	context_messages?: SourceSelection[]
	original_account?: string | null
	operation_id?: string
}

export function memoryTypes(record: MarkdownRecord): string[] {
	return (record.taxonomies?.memory_type ?? []).flatMap((value) =>
		value.type === "text" && value.text?.trim() ? [value.text.trim()] : [],
	)
}

/** Compact recall and UI content; complete originals remain available through record reads. */
export function memoryText(record: MarkdownRecord): string {
	return standaloneMemory(record.body ?? "")?.text ?? record.body ?? ""
}

function digest(value: unknown): string {
	const canonical = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(canonical)
		if (v && typeof v === "object")
			return Object.fromEntries(
				Object.entries(v)
					.filter(([, x]) => x !== undefined)
					.sort(([a], [b]) => a.localeCompare(b))
					.map(([k, x]) => [k, canonical(x)]),
			)
		return v
	}
	return createHash("sha256")
		.update(JSON.stringify(canonical(value)))
		.digest("hex")
}

function publicationDigest(record: MarkdownRecord): string {
	const { format: _format, created_at: _created, updated_at: _updated, ...fields } = record
	const extra = { ...fields.extra }
	delete extra.publication_sha256
	// Account for the engine's normalization when checking an identical retry.
	const value = (input: MemoryValue): unknown => {
		if (input.type === "text") {
			// The engine omits text when its normalized value is empty.
			const text = input.text?.trim() ?? ""
			return { type: "text", ...(text ? { text } : {}) }
		}
		if (input.type === "list")
			return { type: "list", ...(input.items?.length ? { items: input.items.map(value) } : {}) }
		if (input.type === "time")
			return {
				type: "time",
				time: Object.fromEntries(Object.entries(input.time).filter(([, v]) => v !== false && v !== "")),
			}
		return input
	}
	const normalized = { ...fields, extra } as Record<string, unknown>
	if (fields.taxonomies)
		normalized.taxonomies = Object.fromEntries(
			Object.entries(fields.taxonomies).map(([name, entries]) => {
				const values = entries.map(value)
				return [name.trim(), [...new Map(values.map((v) => [digest(v), v])).values()]]
			}),
		)
	if (!Object.keys(fields.taxonomies ?? {}).length) delete normalized.taxonomies
	if (fields.links?.length)
		normalized.links = fields.links.map((link) => ({ ...link, relation: link.relation.trim() }))
	for (const key of ["title", "kind", "body"]) if (!normalized[key]) delete normalized[key]
	for (const key of ["links", "sources"])
		if (!(normalized[key] as unknown[] | undefined)?.length) delete normalized[key]
	return digest(normalized)
}

/** One deterministic publication path for the tool and ordinary storage adapter. */
export async function createMemoryRecord(
	engine: MarkdownMemoryEngine,
	input: MarkdownRecord,
	evidence: MemoryEvidence = {},
	options: {
		signal?: AbortSignal
		files?: FileChatStore
		origin?: { session_id: string; message_id: number; invocation_id: string }
	} = {},
) {
	if (
		evidence.operation_id !== undefined &&
		(typeof evidence.operation_id !== "string" ||
			!evidence.operation_id.trim() ||
			evidence.operation_id.length > 512)
	)
		throw new Error("operation_id must be a nonempty stable operation identifier")
	if (evidence.operation_id && input.id) throw new Error("Supply operation_id or record.id, not both")
	const record = structuredClone(input)
	const id = evidence.operation_id ? memoryId(evidence.operation_id) : (record.id ?? memoryId())
	const inputDigest = digest({ record, evidence })
	const replay = async () => {
		if (!evidence.operation_id) return null
		let saved
		try {
			saved = await engine.run("get", { id }, options)
		} catch (error) {
			if (error instanceof MemoryEngineError && error.code === "not_found") return null
			throw error
		}
		if (
			saved.record.extra?.operation_sha256 !== inputDigest ||
			saved.record.extra?.publication_sha256 !== publicationDigest(saved.record)
		)
			throw new Error("Memory operation already exists with different or edited content")
		// A retry completes the durability boundary even after its chat sources were deleted.
		for (const path of [join(engine.root, saved.path), join(engine.root, "records")]) {
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
			try {
				fsyncSync(fd)
			} finally {
				closeSync(fd)
			}
		}
		return { id, path: saved.path, hash: saved.hash, replayed: true }
	}
	const previous = await replay()
	if (previous) return previous
	const hasEvidence =
		evidence.source_messages !== undefined ||
		evidence.original_account !== undefined ||
		evidence.context_messages !== undefined
	if (hasEvidence) {
		if (record.sources?.length)
			throw new Error(
				"Supply source_messages and context_messages instead of record.sources when attaching chat evidence",
			)
		attachEvidence(record, record.body ?? "", evidence, options.files)
	} else if (standaloneMemory(record.body ?? "")) {
		record.body = memoryBody({ title: record.title, memory: record.body ?? "" }, [])
	}

	// Runtime attribution is a reference to Clara's own expression, never user testimony.
	if (options.origin)
		record.sources = [...(record.sources ?? []), { kind: "context", role: "assistant", ...options.origin }]
	record.id = id
	if (evidence.operation_id) {
		record.extra = { ...record.extra, operation_sha256: inputDigest }
		record.extra.publication_sha256 = publicationDigest(record)
	}
	try {
		return { ...(await engine.run("create", record, options)), replayed: false }
	} catch (error) {
		if (options.signal?.aborted) throw error
		const winner = await replay()
		if (winner) return winner
		throw error
	}
}

/** Optional evidence is the same operation for every memory, independent of taxonomy. */
function attachEvidence(record: MarkdownRecord, text: string, evidence: MemoryEvidence, files?: FileChatStore): void {
	validateStandalone(record.title, text)
	const accounts =
		evidence.source_messages !== undefined || evidence.original_account != null
			? prepareAccounts(
					evidence.source_messages !== undefined
						? {
								sources: evidence.source_messages,
								...(evidence.original_account !== undefined
									? { account: evidence.original_account }
									: {}),
							}
						: { account: evidence.original_account },
					files,
				)
			: []
	const context = resolveContextSources(evidence.context_messages, files)
	record.body = memoryBody({ title: record.title, memory: text.trim() }, accounts, context)
	record.sources = [
		...accounts.flatMap(({ source }) => (source ? [{ ...source }] : [])),
		...context.map((source) => ({ ...source, kind: "context" })),
	]
	if (!record.sources.length) delete record.sources
}

function merge(target: Record<string, unknown>, patch: Record<string, unknown>): void {
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) delete target[key]
		else if (value && typeof value === "object" && !Array.isArray(value)) {
			const current = Object.hasOwn(target, key) ? target[key] : undefined
			const child =
				current && typeof current === "object" && !Array.isArray(current)
					? (current as Record<string, unknown>)
					: {}
			merge(child, value as Record<string, unknown>)
			Object.defineProperty(target, key, { value: child, enumerable: true, writable: true, configurable: true })
		} else Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
	}
}

/** Plain text edits retain attachments; evidence arguments explicitly replace or clear them. */
export async function patchMemoryRecord(
	engine: MarkdownMemoryEngine,
	id: string,
	expected_hash: string,
	changes: Record<string, unknown>,
	options: {
		signal?: AbortSignal
		replaceMetadata?: Record<string, unknown>
		evidence?: MemoryEvidence
		appendEvidence?: boolean
		files?: FileChatStore
	} = {},
) {
	for (const field of Object.keys(changes))
		if (!["title", "kind", "body", "taxonomies", "links", "sources", "extra"].includes(field))
			throw new Error(`Field ${field} cannot be patched`)
	const document = await engine.run("get", { id }, options)
	if (document.hash !== expected_hash)
		throw new MemoryEngineError("Memory changed: read it again before writing", "conflict")
	const record = structuredClone(document.record)
	merge(record as unknown as Record<string, unknown>, changes)
	// The API adapter replaces its complete metadata map; native tool patches remain recursive.
	if (options.replaceMetadata !== undefined)
		record.extra = { ...record.extra, metadata: structuredClone(options.replaceMetadata) }
	const text = Object.hasOwn(changes, "body") ? (record.body ?? "") : memoryText(document.record)
	if (Object.hasOwn(changes, "body") || Object.hasOwn(changes, "title"))
		record.body = replaceMemoryText(document.record.body ?? "", record.title, text)
	if (options.evidence) {
		if (Object.hasOwn(changes, "sources"))
			throw new Error("Supply source_messages and context_messages or record.sources, not both")
		attachEvidence(record, text, options.evidence, options.files)
		if (options.appendEvidence) {
			const accounts = [
				...originalAccounts(document.record.body ?? "", document.record.sources),
				...originalAccounts(record.body ?? "", record.sources),
			]
			const unique = [...new Map(accounts.map((account) => [JSON.stringify(account), account])).values()]
			record.sources = [
				...new Map(
					[...(document.record.sources ?? []), ...(record.sources ?? [])].map((source) => [
						JSON.stringify(source),
						source,
					]),
				).values(),
			]
			const context = validateContextSources(
				record.sources
					.filter((source) => source.kind === "context" && typeof source.sha256 === "string")
					.map(({ kind: _kind, ...source }) => source),
			)
			record.body = memoryBody({ title: record.title, memory: text }, unique as OriginalAccount[], context)
		}
	}

	return engine.run("update", { record, expected_hash }, options)
}
