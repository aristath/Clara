import { consolidatedOperation } from "./consolidation-ledger"
import { digest, publicationDigest } from "./record-digest"
import { join } from "node:path"
import { constants, openSync, closeSync, fsyncSync } from "node:fs"
import { standaloneMemory, replaceMemoryText } from "./user-history"
import { memoryId } from "./identity"
import { MemoryEngineError, type MarkdownMemoryEngine, type MarkdownRecord } from "./markdown-engine"

export function memoryTypes(record: MarkdownRecord): string[] {
	return (record.taxonomies?.memory_type ?? []).flatMap((value) =>
		value.type === "text" && value.text?.trim() ? [value.text.trim()] : [],
	)
}

/** Standalone content for recall and UI; existing attachment bytes remain stored unchanged. */
export function memoryText(record: MarkdownRecord): string {
	return standaloneMemory(record.body ?? "")?.text ?? record.body ?? ""
}

/** One deterministic publication path for the tool and ordinary storage adapter. */
export async function createMemoryRecord(
	engine: MarkdownMemoryEngine,
	input: MarkdownRecord,
	operation: { operation_id?: string } = {},
	options: {
		signal?: AbortSignal
	} = {},
) {
	if (
		operation.operation_id !== undefined &&
		(typeof operation.operation_id !== "string" ||
			!operation.operation_id.trim() ||
			operation.operation_id.length > 512)
	)
		throw new Error("operation_id must be a nonempty stable operation identifier")
	if (operation.operation_id && input.id) throw new Error("Supply operation_id or record.id, not both")
	const record = structuredClone(input)
	const id = operation.operation_id ? memoryId(operation.operation_id) : (record.id ?? memoryId())
	const inputDigest = digest({ record, operation })
	const replay = async () => {
		if (!operation.operation_id) return null
		let saved
		try {
			saved = await engine.run("get", { id }, options)
		} catch (error) {
			if (error instanceof MemoryEngineError && error.code === "not_found") return null
			throw error
		}
		if (
			(saved.record.extra?.operation_sha256 !== inputDigest &&
				consolidatedOperation(engine.root, id) !== inputDigest) ||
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
		return { id: saved.record.id, path: saved.path, hash: saved.hash, replayed: true }
	}
	const previous = await replay()
	if (previous) return previous

	record.id = id
	if (operation.operation_id) {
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

/** Updates preserve storage fields not explicitly changed. */
export async function patchMemoryRecord(
	engine: MarkdownMemoryEngine,
	id: string,
	expected_hash: string,
	changes: Record<string, unknown>,
	options: {
		signal?: AbortSignal
		replaceMetadata?: Record<string, unknown>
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

	return engine.run("update", { record, expected_hash }, options)
}
