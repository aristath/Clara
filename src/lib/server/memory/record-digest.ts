import { createHash } from "node:crypto"
import type { MarkdownRecord, MemoryValue } from "./markdown-engine"

export function digest(value: unknown): string {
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

export function publicationDigest(record: MarkdownRecord): string {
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
