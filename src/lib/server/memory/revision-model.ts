import type { Settings, MemoryTaxonomies } from "@clara/shared"
import { memoryCompletion } from "./model"
import { llmString } from "../llm/strings"
import { validMemoryValue } from "./values"
import { revisionResponseFormat } from "./revision-schema"

export interface MemoryRevision {
	title: string
	subject: string
	aliases: string[]
	replaces: string[]
	text: string
	taxonomies: MemoryTaxonomies
}
export interface RevisionPlan {
	memories: MemoryRevision[]
	needs_context: string[]
}
export interface RevisionAccount {
	id: string
	title?: string
	text: string
	subject?: string
	aliases?: string[]
	taxonomies: MemoryTaxonomies
}
export interface RevisionInput {
	incoming: RevisionAccount
	existing: RevisionAccount[]
	searched: string[]
	routing?: boolean
	focus?: { subject: string; text: string }
}
export type RevisionRequest = (
	input: RevisionInput,
	proposed?: RevisionPlan,
	signal?: AbortSignal,
	contextWindow?: number,
) => Promise<RevisionPlan>

const object = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value)
const strings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((v) => typeof v === "string" && !!v.trim())

export function validateMemoryRevision(memory: unknown): asserts memory is MemoryRevision {
	if (
		!object(memory) ||
		Object.keys(memory).some(
			(k) => !["title", "subject", "aliases", "replaces", "text", "taxonomies"].includes(k),
		) ||
		typeof memory.title !== "string" ||
		!memory.title.trim() ||
		/[\r\n]/u.test(memory.title) ||
		typeof memory.subject !== "string" ||
		!memory.subject.trim() ||
		!strings(memory.aliases) ||
		!strings(memory.replaces) ||
		typeof memory.text !== "string" ||
		!memory.text.trim() ||
		!object(memory.taxonomies)
	)
		throw new Error("Each revision needs a title, subject, aliases, replaced IDs, complete text and taxonomies")
	for (const [name, values] of Object.entries(memory.taxonomies))
		if (
			!name.trim() ||
			Buffer.byteLength(name) > 256 ||
			/[\0\r\n]/u.test(name) ||
			!Array.isArray(values) ||
			!values.every((v) => validMemoryValue(v))
		)
			throw new Error(`Invalid memory taxonomy: ${name}`)
	for (const name of ["memory_type", "topics"]) {
		const values = memory.taxonomies[name]
		if (
			!Array.isArray(values) ||
			!values.length ||
			!values.every(
				(v: unknown) => object(v) && v.type === "text" && typeof v.text === "string" && !!v.text.trim(),
			)
		)
			throw new Error(`Each revision needs nonempty ${name} labels`)
	}
}

export function parseRevisionPlan(text: string): RevisionPlan {
	const value: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1"))
	if (
		!object(value) ||
		Object.keys(value).some((k) => !["memories", "needs_context"].includes(k)) ||
		!Array.isArray(value.memories) ||
		(value.needs_context !== undefined && !strings(value.needs_context))
	)
		throw new Error("Invalid memory revision plan")
	const memories: MemoryRevision[] = []
	for (const memory of value.memories) {
		validateMemoryRevision(memory)
		memories.push(memory)
	}
	return { memories, needs_context: value.needs_context ?? [] }
}

/** Each call starts fresh with only the account, relevant current texts and, for review, the draft. */
export function memoryReviser(settings: Settings, contextWindow?: number): RevisionRequest {
	return async (input, proposed, signal) => {
		const review = proposed !== undefined
		const override = review ? settings.memoryStore?.reviewPrompt : settings.memoryStore?.revisionPrompt
		const format = revisionResponseFormat(input.existing)
		return parseRevisionPlan(
			await memoryCompletion(
				settings,
				override?.trim() ? override : llmString(review ? "memory.revision.review" : "memory.revision.write"),
				JSON.stringify({ ...input, ...(review ? { proposed } : {}), output_schema: format.json_schema.schema }),
				signal,
				contextWindow,
				format,
			),
		)
	}
}
