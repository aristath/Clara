import type { Settings } from "@clara/shared"
import { fetchModelContextWindow } from "../integrations/llm"
import { resolvePlanningContextWindow, estimateRequestSafetyTokens, contextSafetyMargin } from "../chat/context-budget"
import { llmString } from "../llm/strings"
import { revisionResponseFormat } from "./revision-schema"
import { markdownMemoryEngine } from "./markdown-config"
import type { EngineDocument } from "./markdown-engine"
import { memoryText } from "./records"
import { revisionCandidates, subjectLabels, subjectKey, textLabels } from "./revision-candidates"
import {
	memoryReviser,
	type RevisionRequest,
	type RevisionInput,
	type RevisionPlan,
	type RevisionAccount,
} from "./revision-model"
import { memoryWasPublished, type MemoryAgentState } from "./agent"
import { publishRevisions, reviewedMemoryPublisher, validateRevisionPlan } from "./revision-publication"
import { digest } from "./record-digest"
import {
	readConsolidation,
	finishConsolidation,
	resolveMemoryId,
	memoryLock,
	writeConsolidation,
} from "./consolidation-ledger"

export interface RevisionDraftCache {
	key?: string
	plan?: RevisionPlan
	agent?: MemoryAgentState
}
const account = (doc: EngineDocument): RevisionAccount => {
	const { subject, aliases, ...taxonomies } = doc.record.taxonomies ?? {}
	const name = textLabels(subject)[0]
	return {
		id: doc.record.id,
		title: doc.record.title,
		text: memoryText(doc.record),
		word_count: memoryText(doc.record).match(/\S+/gu)?.length ?? 0,
		...(name ? { subject: name, aliases: textLabels(aliases) } : {}),
		taxonomies,
	}
}
const defaults = (settings: Settings) => [
	settings.memoryStore?.revisionPrompt?.trim()
		? settings.memoryStore.revisionPrompt
		: llmString("memory.revision.write"),
	settings.memoryStore?.reviewPrompt?.trim()
		? settings.memoryStore.reviewPrompt
		: llmString("memory.revision.review"),
]
/** Reserve enough room for the full draft, previous accounts, review and a complete reply. */
export function revisionInputFits(settings: Settings, input: RevisionInput, window: number): boolean {
	const prompts = defaults(settings)
	const instructions = Math.max(
		...prompts.map((prompt) => estimateRequestSafetyTokens([{ role: "system", content: prompt }])),
	)
	const data = estimateRequestSafetyTokens([{ role: "user", content: JSON.stringify(input) }])
	const contract = estimateRequestSafetyTokens([
		{
			role: "user",
			content: JSON.stringify(
				revisionResponseFormat(input.existing, input.focus ? undefined : input.incoming).json_schema.schema,
			),
		},
	])
	return instructions + contract + data * 3 + contextSafetyMargin(window) < window
}

/** The only durable work item is the original capture. Drafts are volatile until reviewed publication. */
export async function processMemoryCapture(
	settings: Settings,
	capture: string,
	signal?: AbortSignal,
	request?: RevisionRequest,
	beforeRequest: () => void = () => undefined,
	cache: RevisionDraftCache = {},
): Promise<void> {
	const engine = markdownMemoryEngine(settings)
	if (readConsolidation(engine.root).transaction) {
		await finishConsolidation(engine, signal, beforeRequest)
		return
	}
	if (!readConsolidation(engine.root).pending[capture]) return
	const target = resolveMemoryId(engine.root, capture)
	if (target !== capture) {
		beforeRequest()
		let exists = true
		try {
			await engine.run("get", { id: target }, { signal })
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "not_found") exists = false
			else throw error
		}
		if (exists) {
			beforeRequest()
			await engine.run("embed", { ids: [target] }, { signal })
		}
		await memoryLock(engine.root, () => {
			const ledger = readConsolidation(engine.root)
			delete ledger.pending[capture]
			writeConsolidation(engine.root, ledger)
		})
		return
	}

	beforeRequest()
	const window = resolvePlanningContextWindow(
		settings.contextSize,
		await fetchModelContextWindow(
			settings.llmBaseUrl,
			settings.llmApiKey,
			settings.defaultModel,
			signal ?? new AbortController().signal,
		),
	)
	const revise = request ?? memoryReviser(settings, window)
	let selected = await revisionCandidates(engine, capture, signal, [], beforeRequest)
	const searched: string[] = [],
		states = new Map<string, number>()
	const checked = async (
		input: RevisionInput,
		documents: EngineDocument[],
		draftCache: RevisionDraftCache = cache,
	): Promise<RevisionPlan> => {
		const key = digest({
			input,
			hashes: documents.map((d) => d.hash),
			incoming: selected.incoming.hash,
			prompts: defaults(settings),
			model: settings.defaultModel,
		})
		if (draftCache.key !== key) {
			draftCache.agent = {}
			draftCache.plan = undefined
			draftCache.key = key
		}
		let proposed = draftCache.key === key ? draftCache.plan : undefined
		if (!proposed) {
			beforeRequest()
			proposed = await revise(
				input,
				undefined,
				signal,
				window,
				input.routing || input.focus
					? undefined
					: reviewedMemoryPublisher(engine, selected.incoming, documents, false, signal),
				draftCache.agent,
			)
			draftCache.key = key
			draftCache.plan = proposed
		}
		if (proposed.needs_context.length || memoryWasPublished(proposed)) return proposed
		beforeRequest()
		const reviewed = await revise(
			input,
			proposed,
			signal,
			window,
			input.routing || input.focus
				? undefined
				: reviewedMemoryPublisher(engine, selected.incoming, documents, false, signal),
			draftCache.agent,
		)
		if (!reviewed.needs_context.length)
			validateRevisionPlan(reviewed, documents, input.focus ? undefined : selected.incoming)
		return reviewed
	}
	for (;;) {
		const input: RevisionInput = {
			incoming: account(selected.incoming),
			existing: selected.documents.map(account),
			searched: [...searched],
		}
		const state = digest({
			incoming: input.incoming,
			existing: input.existing,
			hashes: selected.documents.map((d) => d.hash),
		})
		const visits = (states.get(state) ?? 0) + 1
		// One retry can tell the model that its requested search found no further accounts.
		if (visits > 2)
			throw new Error(
				"Revision requested more context without finding new accounts; incoming account remains pending",
			)
		states.set(state, visits)
		let plan: RevisionPlan
		if (revisionInputFits(settings, input, window)) plan = await checked(input, selected.documents)
		else {
			// A large candidate set is routed in temporary reviewed groups, never persisted as fragments.
			const routing: RevisionInput = { incoming: input.incoming, existing: [], searched: [], routing: true }
			if (!revisionInputFits(settings, routing, window))
				throw new Error("Incoming account exceeds the model context; it remains pending")
			const portions = await checked(routing, [], {})
			if (portions.needs_context.length || portions.memories.some((m) => m.replaces.length))
				throw new Error("Invalid focused routing result")
			if (portions.discard.length) {
				plan = portions
				selected = { incoming: selected.incoming, documents: [] }
			} else {
				const combined: RevisionPlan = { memories: [], discard: [], needs_context: [] },
					previous = new Map<string, EngineDocument>()
				for (const portion of portions.memories) {
					const routed: EngineDocument = {
						...selected.incoming,
						record: {
							...selected.incoming.record,
							body: portion.text,
							taxonomies: {
								...portion.taxonomies,
								subject: [{ type: "text", text: portion.subject }],
								aliases: portion.aliases.map((text) => ({ type: "text", text })),
							},
						},
					}
					const found = await revisionCandidates(
						engine,
						capture,
						signal,
						[portion.subject, ...portion.aliases],
						beforeRequest,
						routed,
					)
					// Direct known subjects take priority over merely similar accounts when context is constrained.
					const labels = new Set([portion.subject, ...portion.aliases].map(subjectKey))
					const direct = found.documents.filter((d) =>
						[
							...subjectLabels(d),
							...(d.record.taxonomies?.people ?? []).flatMap((v) =>
								v.type === "text" && v.text ? [v.text] : [],
							),
						].some((l) => labels.has(subjectKey(l))),
					)
					const docs = direct.length ? direct : found.documents
					const focus: RevisionInput = {
						incoming: input.incoming,
						focus: { subject: portion.subject, text: portion.text },
						existing: docs.map(account),
						searched: [portion.subject, ...portion.aliases],
					}
					if (!revisionInputFits(settings, focus, window))
						throw new Error(
							`A subject exceeds the model context (${docs.length} accounts, ${JSON.stringify(focus).length} characters, ${window} tokens); its complete incoming account remains pending`,
						)
					const reviewed = await checked(focus, docs, {})
					combined.memories.push(...reviewed.memories)
					combined.discard.push(...reviewed.discard)
					combined.needs_context.push(...reviewed.needs_context)
					for (const doc of docs) previous.set(doc.record.id, doc)
				}
				plan = { ...combined, needs_context: [...new Set(combined.needs_context)] }
				selected = { incoming: selected.incoming, documents: [...previous.values()] }
			}
		}
		signal?.throwIfAborted()
		if (plan.needs_context.length) {
			const additional = plan.needs_context.filter((q) => !searched.some((s) => subjectKey(s) === subjectKey(q)))
			if (!additional.length)
				throw new Error("Revision could not resolve its requested context; account remains pending")
			searched.push(...additional)
			selected = await revisionCandidates(engine, capture, signal, searched, beforeRequest)
			delete cache.key
			delete cache.plan
			continue
		}
		if (memoryWasPublished(plan)) return
		if (!revisionInputFits(settings, input, window)) {
			const finalInput: RevisionInput = {
				incoming: account(selected.incoming),
				existing: selected.documents.map(account),
				searched,
			}
			plan = await revise(
				finalInput,
				plan,
				signal,
				window,
				reviewedMemoryPublisher(engine, selected.incoming, selected.documents, false, signal),
			)
			if (memoryWasPublished(plan)) return
		}
		await publishRevisions(engine, selected.incoming, selected.documents, plan, signal)
		delete cache.key
		delete cache.plan
		beforeRequest()
		await finishConsolidation(engine, signal, beforeRequest)
		return
	}
}
