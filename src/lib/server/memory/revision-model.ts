import type { Settings, MemoryTaxonomies } from "@clara/shared"
import { memoryCompletion } from "./model"
import { llmString } from "../llm/strings"
import { validMemoryValue } from "./values"
import { memoryAgent, type MemoryPublisher, type MemoryAgentState } from "./agent"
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
	discard: { id: string; reason: string }[]
	needs_context: string[]
}
export interface RevisionAccount {
	id: string
	title?: string
	text: string
	word_count?: number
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
	publish?: MemoryPublisher,
	state?: MemoryAgentState,
) => Promise<RevisionPlan>

const object = (value: unknown): value is Record<string, unknown> =>
	!!value && typeof value === "object" && !Array.isArray(value)
const strings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((v) => typeof v === "string" && !!v.trim())

export function validateMemoryRevision(memory: unknown): asserts memory is MemoryRevision {
	if (
		!object(memory) ||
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
	// Some providers emit literal formatting controls inside JSON strings despite
	// schema decoding. Escape those controls without reconstructing missing JSON.
	const document = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/u, "$1")
	const escaped = document.replace(/"(?:\\[\s\S]|[^"\\])*"/gu, (literal) =>
		literal.replace(/\p{Cc}/gu, (character) => JSON.stringify(character).slice(1, -1)),
	)
	const value: unknown = JSON.parse(escaped, (_key: string, value: unknown) =>
		typeof value === "string"
			? value.replace(/\p{Cc}/gu, (character) => (["\n", "\r", "\t"].includes(character) ? character : "\n"))
			: value,
	)
	if (
		!object(value) ||
		Object.keys(value).some((k) => !["memories", "discard", "needs_context"].includes(k)) ||
		!Array.isArray(value.memories) ||
		(value.discard !== undefined &&
			(!Array.isArray(value.discard) ||
				!value.discard.every(
					(d) =>
						object(d) &&
						typeof d.id === "string" &&
						!!d.id.trim() &&
						typeof d.reason === "string" &&
						!!d.reason.trim(),
				))) ||
		(value.needs_context !== undefined && !strings(value.needs_context))
	)
		throw new Error("Invalid memory revision plan")
	const memories: MemoryRevision[] = []
	for (const memory of value.memories) {
		validateMemoryRevision(memory)
		const { title, subject, aliases, replaces, text, taxonomies } = memory
		memories.push({ title, subject, aliases, replaces, text, taxonomies })
	}
	const discard = (value.discard ?? []) as RevisionPlan["discard"]
	const ids = discard.map((d) => d.id)
	if (new Set(ids).size !== ids.length || memories.some((m) => m.replaces.some((id) => ids.includes(id))))
		throw new Error("A memory can be discarded once and cannot also be replaced")
	return { memories, discard, needs_context: value.needs_context ?? [] }
}

/** Each call starts fresh with only the account, relevant current texts and, for review, the draft. */
export function memoryReviser(settings: Settings, contextWindow?: number): RevisionRequest {
	return async (input, proposed, signal, _window, publish, state) => {
		if (publish)
			return memoryAgent(
				settings,
				settings.memoryStore?.revisionPrompt?.trim()
					? settings.memoryStore.revisionPrompt
					: llmString("memory.revision.write"),
				{
					...input,
					...(proposed ? { proposed } : {}),
				},
				input.existing,
				publish,
				signal,
				state,
			)
		const review = proposed !== undefined
		const override = review ? settings.memoryStore?.reviewPrompt : settings.memoryStore?.revisionPrompt
		const format = revisionResponseFormat(input.existing, input.focus ? undefined : input.incoming)
		return parseRevisionPlan(
			await memoryCompletion(
				settings,
				override?.trim() ? override : llmString(review ? "memory.revision.review" : "memory.revision.write"),
				JSON.stringify({
					...input,
					...(review ? { proposed } : {}),
					output_schema: format.json_schema.schema,
				}),
				signal,
				contextWindow,
				format,
			),
		)
	}
}
