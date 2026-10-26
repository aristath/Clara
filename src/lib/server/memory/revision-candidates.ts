import { messageChunks } from "../chat/message-embeddings"
import type { EngineDocument, MarkdownMemoryEngine, MemoryValue } from "./markdown-engine"
import { memoryText } from "./records"
import { readConsolidation, resolveMemoryId } from "./consolidation-ledger"

export const subjectKey = (text: string) => text.normalize("NFKC").trim().toLocaleLowerCase().replace(/\s+/gu, " ")
export function textLabels(values: MemoryValue[] = []): string[] {
	return values.flatMap((value) => (value.type === "text" && value.text?.trim() ? [value.text.trim()] : []))
}
export function subjectLabels(document: EngineDocument): string[] {
	const t = document.record.taxonomies ?? {}
	return [...new Set([...textLabels(t.subject), ...textLabels(t.aliases)])]
}
function mentions(text: string, label: string): boolean {
	const escaped = subjectKey(label).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
	return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "u").test(subjectKey(text))
}

export interface RevisionCandidates {
	incoming: EngineDocument
	documents: EngineDocument[]
}

/** Direct subject/alias matches do not expand through other people mentioned in a record. */
export async function revisionCandidates(
	engine: MarkdownMemoryEngine,
	capture: string,
	signal?: AbortSignal,
	queries: string[] = [],
	beforeRequest: () => void = () => undefined,
	incomingOverride?: EngineDocument,
): Promise<RevisionCandidates> {
	const incoming = incomingOverride ?? (await engine.run("get", { id: capture }, { signal }))
	const pending = readConsolidation(engine.root).pending
	const page = await engine.run("query", { limit: Number.MAX_SAFE_INTEGER }, { signal })
	const ids = page.items
		.filter((item) => item.id !== capture && !pending[item.id] && resolveMemoryId(engine.root, item.id) === item.id)
		.map((item) => item.id)
	if (!ids.length) return { incoming, documents: [] }
	const { items } = await engine.run("get-many", { ids }, { signal })
	const byId = new Map(items.map((doc) => [doc.record.id, doc]))
	const texts = [memoryText(incoming.record), ...queries]
	const scores = new Map<string, number>()
	const labels = new Map<string, Set<string>>()
	for (const doc of items) {
		// Existing catalogues need no migration: selective legacy person/topic labels also route captures.
		for (const label of [
			...subjectLabels(doc),
			...textLabels(doc.record.taxonomies?.people),
			...textLabels(doc.record.taxonomies?.topics),
		]) {
			const key = subjectKey(label),
				matches = labels.get(key) ?? new Set<string>()
			matches.add(doc.record.id)
			labels.set(key, matches)
		}
	}
	for (const doc of items) {
		const primary = subjectLabels(doc)
		if (primary.some((label) => texts.some((text) => mentions(text, label)))) scores.set(doc.record.id, 3)
	}
	for (const [label, matches] of labels) {
		// Ubiquitous participant labels are not evidence that the whole catalogue concerns this account.
		if (matches.size >= Math.max(2, Math.ceil(items.length / 2))) continue
		if (texts.some((text) => mentions(text, label)))
			for (const id of matches)
				if (!subjectLabels(byId.get(id)!).length) scores.set(id, Math.max(scores.get(id) ?? 0, 2))
	}
	beforeRequest()
	const semantic = await engine.run(
		"search-many",
		{
			queries: [
				...new Set(
					texts
						.flatMap((text) => [text, ...text.split(/(?<=[.!?])\s+|\n+/u)])
						.filter((text) => text.trim())
						.flatMap(messageChunks),
				),
			].map((text) => ({
				text,
				mode: "semantic",
				limit: 1,
				filter: { ids },
			})),
		},
		{ signal },
	)
	if (semantic.results.some((result) => result.mode !== "semantic" || result.degraded?.length))
		throw new Error("Semantic candidate retrieval unavailable; incoming account remains pending", {
			cause: semantic.results.flatMap((result) => result.degraded ?? []).join("; "),
		})
	// Semantic matches are routing seeds, not a pairwise merge decision. Expand each
	// seed's own subject, never all people mentioned in it or a transitive neighbourhood.
	for (const result of semantic.results)
		for (const hit of result.items) {
			scores.set(hit.id, Math.max(scores.get(hit.id) ?? -1, hit.score ?? 0))
			const seed = byId.get(hit.id)
			if (!seed) continue
			const primary = subjectLabels(seed)
			if (primary.length) {
				const keys = new Set(primary.map(subjectKey))
				for (const doc of items)
					if (subjectLabels(doc).some((label) => keys.has(subjectKey(label))))
						scores.set(doc.record.id, Math.max(scores.get(doc.record.id) ?? -1, hit.score ?? 0))
			} else {
				for (const label of [
					...textLabels(seed.record.taxonomies?.people),
					...textLabels(seed.record.taxonomies?.topics),
				]) {
					const matches = labels.get(subjectKey(label))!
					if (matches.size >= Math.max(2, Math.ceil(items.length / 2))) continue
					for (const id of matches)
						if (!subjectLabels(byId.get(id)!).length)
							scores.set(id, Math.max(scores.get(id) ?? -1, hit.score ?? 0))
				}
			}
		}

	return {
		incoming,
		documents: items
			.filter((doc) => scores.has(doc.record.id))
			.sort(
				(a, b) =>
					scores.get(b.record.id)! - scores.get(a.record.id)! ||
					a.record.created_at.localeCompare(b.record.created_at) ||
					a.record.id.localeCompare(b.record.id),
			),
	}
}
