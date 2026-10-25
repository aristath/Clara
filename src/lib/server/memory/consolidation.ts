import type { Settings } from "@clara/shared"
import { markdownMemoryEngine } from "./markdown-config"
import type { MarkdownMemoryEngine, EngineDocument, MarkdownRecord, MemoryValue } from "./markdown-engine"
import { memoryText } from "./records"
import { memoryBody, originalAccounts } from "./user-history"
import type { OriginalAccount } from "./accounts"
import type { ContextSource } from "./source-context"
import { digest, publicationDigest } from "./record-digest"
import { memoryId } from "./identity"
import {
	commitConsolidation,
	memoryLock,
	readConsolidation,
	writeConsolidation,
	resolveMemoryId,
} from "./consolidation-ledger"
import { memoryJudge, type MemoryJudge, type ConsolidationDecision } from "./consolidation-judge"

const unique = <T>(items: T[]): T[] => [...new Map(items.map((item) => [digest(item), item])).values()]
function mergeExtra(a: Record<string, unknown> = {}, b: Record<string, unknown> = {}): Record<string, unknown> {
	const result = { ...a }
	for (const [key, value] of Object.entries(b)) {
		if (["operation_sha256", "publication_sha256", "capture_sha256"].includes(key)) continue
		if (!Object.hasOwn(result, key))
			Object.defineProperty(result, key, { value, enumerable: true, writable: true, configurable: true })
		else if (digest(result[key]) !== digest(value)) {
			if (Array.isArray(result[key]) && Array.isArray(value))
				result[key] = unique([...(result[key] as unknown[]), ...(value as unknown[])])
			else if (
				result[key] &&
				value &&
				typeof result[key] === "object" &&
				typeof value === "object" &&
				!Array.isArray(result[key]) &&
				!Array.isArray(value)
			)
				result[key] = mergeExtra(result[key] as Record<string, unknown>, value as Record<string, unknown>)
			else throw new Error("Distinct memory metadata must remain separate")
		}
	}
	return result
}
function mergedRecord(
	existing: EngineDocument,
	incoming: EngineDocument,
	decision: ConsolidationDecision,
): MarkdownRecord & { id: string } {
	const winner = decision.action === "KEEP_EXISTING" ? existing.record : incoming.record
	if (existing.record.kind && incoming.record.kind && existing.record.kind !== incoming.record.kind)
		throw new Error("Different memory kinds must remain separate")
	for (const [key, values] of Object.entries(existing.record.taxonomies ?? {})) {
		const other = incoming.record.taxonomies?.[key]
		if (!other?.length) continue
		// Descriptive text labels can differ without conflicting; preserve their union.
		const structured = values.filter((value) => value.type !== "text")
		const otherStructured = other.filter((value) => value.type !== "text")
		if (!structured.length || !otherStructured.length) continue
		const a = new Set(structured.map(digest)),
			b = new Set(otherStructured.map(digest))
		if (![...a].every((v) => b.has(v)) && ![...b].every((v) => a.has(v)))
			throw new Error("Conflicting labels must remain separate")
	}
	const sources = unique([...(existing.record.sources ?? []), ...(incoming.record.sources ?? [])])
	const accounts = unique([
		...originalAccounts(existing.record.body ?? "", existing.record.sources),
		...originalAccounts(incoming.record.body ?? "", incoming.record.sources),
	]) as OriginalAccount[]
	const context = sources.filter(
		(s) => s.kind === "context" && typeof s.sha256 === "string",
	) as unknown as ContextSource[]
	const text = decision.action === "COMBINE" ? decision.memory! : memoryText(winner)
	const taxonomies: Record<string, MemoryValue[]> = Object.create(null) as Record<string, MemoryValue[]>
	for (const record of [existing.record, incoming.record])
		for (const [key, values] of Object.entries(record.taxonomies ?? {}))
			taxonomies[key] = unique([...(taxonomies[key] ?? []), ...values])
	const record: MarkdownRecord & { id: string } = {
		...winner,
		id:
			decision.action === "COMBINE"
				? memoryId(`combine:${existing.hash}:${incoming.hash}:${digest(text)}`)
				: winner.id,
		kind: winner.kind ?? existing.record.kind ?? incoming.record.kind,
		body: memoryBody({ title: winner.title, memory: text }, accounts, context),
		sources,
		taxonomies,
		links: unique([...(existing.record.links ?? []), ...(incoming.record.links ?? [])]),
		extra: mergeExtra(winner.extra, winner === existing.record ? incoming.record.extra : existing.record.extra),
	}
	if (decision.action === "COMBINE") {
		delete record.extra!.operation_sha256
		delete record.extra!.capture_sha256
		delete record.created_at
		delete record.updated_at
	}
	record.extra!.publication_sha256 = publicationDigest(record)
	return record
}
function replaceReferences(
	record: MarkdownRecord & { id: string },
	retired: Set<string>,
	target: string,
): MarkdownRecord & { id: string } {
	const value = (v: MemoryValue): MemoryValue =>
		v.type === "reference" && retired.has(v.ref)
			? { ...v, ref: target }
			: v.type === "list"
				? { ...v, items: v.items?.map(value) }
				: v
	return {
		...record,
		...(record.links
			? { links: unique(record.links.map((l) => (retired.has(l.target) ? { ...l, target } : l))) }
			: {}),
		...(record.taxonomies
			? {
					taxonomies: Object.fromEntries(
						Object.entries(record.taxonomies).map(([k, vs]) => [k, unique(vs.map(value))]),
					),
				}
			: {}),
	}
}

export interface ConsolidationProposal {
	decision: ConsolidationDecision
	requested: ConsolidationDecision
	coverage: ConsolidationDecision[]
	record?: MarkdownRecord & { id: string }
}
/** Pure comparison and evidence planning, shared by the worker and read-only audits. */
export async function proposeConsolidation(
	existing: EngineDocument,
	incoming: EngineDocument,
	judge: MemoryJudge,
	signal?: AbortSignal,
): Promise<ConsolidationProposal> {
	const requested = await judge(memoryText(existing.record), memoryText(incoming.record), signal)
	const coverage: ConsolidationDecision[] = []
	signal?.throwIfAborted()
	if (requested.action === "KEEP_BOTH") return { requested, decision: requested, coverage }
	if (requested.action === "COMBINE")
		for (const source of [existing, incoming]) {
			const checked = await judge(requested.memory!, memoryText(source.record), signal)
			coverage.push(checked)
			if (checked.action !== "KEEP_EXISTING")
				return {
					requested,
					coverage,
					decision: { action: "KEEP_BOTH", reason: "The combined text did not preserve both memories." },
				}
		}
	try {
		return { requested, coverage, decision: requested, record: mergedRecord(existing, incoming, requested) }
	} catch {
		return {
			requested,
			coverage,
			decision: { action: "KEEP_BOTH", reason: "Their metadata cannot be combined without losing distinctions." },
		}
	}
}

/** Applies only decisions rooted in a newly queued capture; there is no historical sweep. */
export async function consolidatePair(
	engine: MarkdownMemoryEngine,
	capture: string,
	existing: EngineDocument,
	incoming: EngineDocument,
	judge: MemoryJudge,
	signal?: AbortSignal,
): Promise<ConsolidationDecision> {
	const proposal = await proposeConsolidation(existing, incoming, judge, signal)
	const decision = proposal.decision
	if (!proposal.record) return decision
	let merged = proposal.record
	const retiring = [existing, incoming].filter((d) => d.record.id !== merged.id)
	const retired = new Set(retiring.map((d) => d.record.id))
	merged = replaceReferences(merged, retired, merged.id)
	merged.extra!.publication_sha256 = publicationDigest(merged)
	const winner = [existing, incoming].find((d) => d.record.id === merged.id)
	const writes = [{ record: merged, ...(winner ? { before: winner.hash } : {}) }]
	// Preserve graph and typed references while the records they name are replaced.
	const page = await engine.run("query", { limit: Number.MAX_SAFE_INTEGER }, { signal })
	const documents = await engine.run(
		"get-many",
		{ ids: page.items.map((h) => h.id).filter((id) => id !== merged.id && !retired.has(id)) },
		{ signal },
	)
	for (const doc of documents.items) {
		const changed = replaceReferences(doc.record, retired, merged.id)
		if (digest(changed) !== digest(doc.record)) {
			if (changed.extra?.operation_sha256)
				changed.extra = { ...changed.extra, publication_sha256: publicationDigest(changed) }
			writes.push({ record: changed, before: doc.hash })
		}
	}
	signal?.throwIfAborted()
	await commitConsolidation(engine, {
		capture,
		writes,
		pending: {
			...Object.fromEntries([existing.record.id, incoming.record.id].map((id) => [id, null])),
			[merged.id]: { ...readConsolidation(engine.root).pending[capture], stage: "unconsolidated", retryAt: 0 },
		},
		retire: retiring.map((d) => ({
			id: d.record.id,
			hash: d.hash,
			target: merged.id,
			created_at: d.record.created_at,
			updated_at: d.record.updated_at,
			...(typeof d.record.extra?.operation_sha256 === "string"
				? { operation: d.record.extra.operation_sha256 }
				: {}),
		})),
	})
	await finishCapture(engine, merged.id, undefined, signal)
	return decision
}

export async function processMemoryCapture(
	settings: Settings,
	capture: string,
	signal?: AbortSignal,
	judge = memoryJudge(settings),
	beforeRequest: () => void = () => undefined,
): Promise<void> {
	const engine = markdownMemoryEngine(settings)
	const pending = readConsolidation(engine.root).pending
	if (!pending[capture]) return
	const target = resolveMemoryId(engine.root, capture)
	if (target !== capture) {
		await finishCapture(engine, capture, undefined, signal)
		return
	}
	let incoming: EngineDocument
	try {
		incoming = await engine.run("get", { id: capture }, { signal })
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "not_found") {
			await finishCapture(engine, capture, undefined, signal)
			return
		}
		throw error
	}
	const candidates = await engine.run("query", { limit: Number.MAX_SAFE_INTEGER }, { signal })
	const eligible = candidates.items
		.filter(
			(hit) =>
				hit.id !== capture &&
				(!pending[hit.id] || pending[hit.id].stage === "unconsolidated") &&
				resolveMemoryId(engine.root, hit.id) === hit.id,
		)
		.map((hit) => hit.id)
	if (!eligible.length) {
		await finishCapture(engine, capture, incoming.hash, signal)
		return
	}
	beforeRequest()
	const results = await engine.run(
		"search",
		{ text: memoryText(incoming.record), mode: "semantic", limit: 1, filter: { ids: eligible } },
		{ signal },
	)
	if (results.degraded?.length || results.mode !== "semantic")
		throw new Error("Semantic candidate retrieval unavailable; captures retained")
	const closest = results.items.find((hit) => hit.id !== capture && resolveMemoryId(engine.root, hit.id) === hit.id)
	if (closest) {
		signal?.throwIfAborted()
		if (resolveMemoryId(engine.root, capture) === capture) {
			const old = await engine.run("get", { id: closest.id }, { signal })
			await consolidatePair(engine, capture, old, incoming, judge, signal)
		}
	}
	await finishCapture(engine, capture, incoming.hash, signal)
}
async function finishCapture(
	engine: MarkdownMemoryEngine,
	capture: string,
	expectedHash?: string,
	signal?: AbortSignal,
) {
	await memoryLock(engine.root, async () => {
		const ledger = readConsolidation(engine.root)
		if (!ledger.pending[capture]) return
		if (expectedHash && (await engine.raw("get", { id: capture })).hash !== expectedHash)
			throw new Error("Memory changed; process it again")
		await engine.raw("embed", { ids: [capture] }, { signal })
		delete ledger.pending[capture]
		writeConsolidation(engine.root, ledger)
	})
}
