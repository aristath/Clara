import { isDeepStrictEqual } from "node:util"
import { memoryAgent, memoryWasPublished, type MemoryPublisher, type MemoryAgentState } from "./agent"
import type { Settings } from "@clara/shared"
import { llmString } from "../llm/strings"
import { fetchModelContextWindow } from "../integrations/llm"
import { contextSafetyMargin, estimateRequestSafetyTokens, resolvePlanningContextWindow } from "../chat/context-budget"
import { memoryCompletion } from "./model"
import { markdownMemoryEngine } from "./markdown-config"
import type { EngineDocument, MarkdownMemoryEngine } from "./markdown-engine"
import { memoryText } from "./records"
import { digest, publicationDigest } from "./record-digest"
import { parseRevisionPlan, type RevisionAccount, type RevisionPlan } from "./revision-model"
import { revisionResponseFormat } from "./revision-schema"
import { publishRevisions, reviewedMemoryPublisher, validateRevisionPlan } from "./revision-publication"
import { finishConsolidation, memoryLock, readConsolidation, writeConsolidation } from "./consolidation-ledger"

export const memoryWordCount = (text: string) => text.match(/\S+/gu)?.length ?? 0
export interface OrganizationInput {
	anchor: string
	feedback?: string
	searched: string[]
	target_words: number
	memories: (RevisionAccount & { word_count: number })[]
}
export type OrganizationRequest = (
	input: OrganizationInput,
	proposed?: RevisionPlan,
	signal?: AbortSignal,
	contextWindow?: number,
	publish?: MemoryPublisher,
	state?: MemoryAgentState,
) => Promise<RevisionPlan>
export interface OrganizationDraftCache {
	key?: string
	plan?: RevisionPlan
	agent?: MemoryAgentState
	approved?: RevisionPlan
	feedback?: { key: string; text: string }
	active?: { root: string; id: string }
	deferred?: Map<string, number>
}
export interface OrganizationProposal {
	input: OrganizationInput
	documents: EngineDocument[]
	draft: RevisionPlan
	reviewed: RevisionPlan
}

export function organizationSettings(settings: Settings) {
	return {
		targetWords: Math.max(1, Math.round(settings.memoryStore?.organizationTargetWords ?? 500)),
		neighbors: Math.max(1, Math.round(settings.memoryStore?.organizationNeighbors ?? 8)),
		prompt: settings.memoryStore?.organizationPrompt?.trim()
			? settings.memoryStore.organizationPrompt
			: llmString("memory.organization.write"),
	}
}

export class OrganizationRejected extends Error {
	constructor(readonly feedback: string) {
		super("MAGI rejected the organization proposal; current memories remain unchanged.")
	}
}

export function memoryOrganizer(
	settings: Settings,
	onResponse?: (text: string, review: boolean) => Promise<void>,
): OrganizationRequest {
	return async (input, proposed, signal, contextWindow, publish, state) => {
		if (publish)
			return memoryAgent(
				settings,
				organizationSettings(settings).prompt,
				{ ...input, ...(proposed ? { proposed } : {}) },
				input.memories,
				publish,
				signal,
				state,
			)
		if (proposed !== undefined) {
			const { runMagiJob } = await import("../tools/workflows/runtime")
			const verdict = await runMagiJob(
				llmString("memory.organization.proposal", {
					material: JSON.stringify({
						...input,
						proposed,
						proposed_word_counts: proposed.memories.map((m) => ({
							title: m.title,
							words: memoryWordCount(m.text),
						})),
					}),
				}),
				{ signal, reasoningEffort: "xhigh" },
			)
			await onResponse?.(verdict, true)
			const decision = [...verdict.matchAll(/CONSENSUS:\s*(approve|reject|error)/gi)].at(-1)?.[1]?.toLowerCase()
			if (decision === "reject") throw new OrganizationRejected(verdict)
			if (decision !== "approve") throw new Error("MAGI review is incomplete; current memories remain unchanged.")
			return proposed
		}
		const format = revisionResponseFormat(input.memories)
		const text = await memoryCompletion(
			settings,
			organizationSettings(settings).prompt,
			JSON.stringify({ ...input, output_schema: format.json_schema.schema }),
			signal,
			contextWindow,
			format,
		)
		await onResponse?.(text, false)
		return parseRevisionPlan(text)
	}
}

function inputFor(anchor: string, documents: EngineDocument[], target: number): OrganizationInput {
	return {
		anchor,
		target_words: target,
		searched: [],
		memories: documents.map((d) => ({
			id: d.record.id,
			title: d.record.title,
			text: memoryText(d.record),
			word_count: memoryWordCount(memoryText(d.record)),
			taxonomies: d.record.taxonomies ?? {},
		})),
	}
}

function fits(settings: Settings, input: OrganizationInput, window: number): boolean {
	const config = organizationSettings(settings)
	const tokens = (content: string) => estimateRequestSafetyTokens([{ role: "user", content }])
	return (
		Math.max(tokens(config.prompt), tokens(llmString("memory.organization.proposal", { material: "" }))) +
			tokens(JSON.stringify(revisionResponseFormat(input.memories))) +
			tokens(JSON.stringify(input)) * 3 +
			contextSafetyMargin(window) <
		window
	)
}

/** Only full-text embedding similarity selects neighbours; labels never expand the group. */
export async function organizationCandidates(
	engine: MarkdownMemoryEngine,
	anchor: EngineDocument,
	limit: number,
	signal?: AbortSignal,
	query = memoryText(anchor.record),
): Promise<EngineDocument[]> {
	const pending = readConsolidation(engine.root).pending
	const page = await engine.run("query", { limit: Number.MAX_SAFE_INTEGER }, { signal })
	const ids = page.items.filter((m) => m.id !== anchor.record.id && !pending[m.id]).map((m) => m.id)
	if (!ids.length) return []
	const found = await engine.run(
		"search-many",
		{
			queries: [{ text: query, mode: "semantic", limit, filter: { ids } }],
		},
		{ signal },
	)
	if (found.results.some((r) => r.mode !== "semantic" || r.degraded?.length))
		throw new Error("Memory organization needs semantic retrieval; current memories remain stored", {
			cause: found.results.flatMap((r) => r.degraded ?? []).join("; "),
		})
	const documents = new Map(found.documents.filter((d) => !d.diagnostics?.length).map((d) => [d.record.id, d]))
	return found.results.flatMap((r) =>
		r.items.flatMap((hit) => {
			const doc = documents.get(hit.id)
			return doc ? [doc] : []
		}),
	)
}

/** Read-only preparation and independent review, also used by the real-memory trial. */
export async function prepareMemoryOrganization(
	settings: Settings,
	anchorId: string,
	options: {
		signal?: AbortSignal
		request?: OrganizationRequest
		beforeRequest?: () => void
		cache?: OrganizationDraftCache
		engine?: MarkdownMemoryEngine
	} = {},
): Promise<OrganizationProposal> {
	const { signal, request, beforeRequest = () => undefined, cache = {} } = options
	const engine = options.engine ?? markdownMemoryEngine(settings)
	const config = organizationSettings(settings)
	beforeRequest()
	const anchor = await engine.run("get", { id: anchorId }, { signal })
	const window = resolvePlanningContextWindow(
		settings.contextSize,
		await fetchModelContextWindow(
			settings.llmBaseUrl,
			settings.llmApiKey,
			settings.defaultModel,
			signal ?? new AbortController().signal,
		),
	)
	let documents = [anchor]
	const addCandidates = (candidates: EngineDocument[]) => {
		for (const doc of candidates) {
			if (documents.some((d) => d.record.id === doc.record.id)) continue
			const group = [...documents, doc]
			if (fits(settings, inputFor(anchorId, group, config.targetWords), window)) documents = group
		}
	}
	beforeRequest()
	addCandidates(await organizationCandidates(engine, anchor, config.neighbors, signal))
	const searched = new Set<string>()
	const organize = request ?? memoryOrganizer(settings)
	for (;;) {
		let input: OrganizationInput = { ...inputFor(anchorId, documents, config.targetWords), searched: [...searched] }
		const key = digest({
			input,
			hashes: documents.map((d) => d.hash),
			config,
			model: settings.defaultModel,
			criteria: llmString("memory.organization.proposal", { material: "" }),
		})
		if (cache.feedback?.key === key) input = { ...input, feedback: cache.feedback.text }
		if (!fits(settings, input, window))
			throw new Error("Memory exceeds the organization context; it remains stored")
		if (cache.key !== key) {
			cache.agent = {}
			cache.plan = undefined
			cache.approved = undefined
			cache.key = key
		}
		let draft = cache.key === key ? cache.plan : undefined
		if (!draft) {
			beforeRequest()
			draft = await organize(
				input,
				undefined,
				signal,
				window,
				reviewedMemoryPublisher(engine, anchor, documents, true, signal),
				cache.agent,
			)
			cache.key = key
			cache.plan = draft
			cache.approved = undefined
		}
		let reviewed = draft
		if (!draft.needs_context.length && !cache.approved && !memoryWasPublished(draft)) {
			beforeRequest()
			try {
				reviewed = await organize(
					input,
					draft,
					signal,
					window,
					reviewedMemoryPublisher(engine, anchor, documents, true, signal),
					cache.agent,
				)
				if (!isDeepStrictEqual(reviewed, draft))
					throw new Error("Review changed the proposal; no memory changes were accepted")
			} catch (error) {
				if (error instanceof OrganizationRejected) {
					cache.feedback = { key, text: error.feedback }
					cache.plan = undefined
					cache.approved = undefined
				}
				throw error
			}
		}
		if (!reviewed.needs_context.length) {
			if (reviewed.memories.length) {
				validateRevisionPlan(reviewed, documents)
				if (reviewed.memories.some((m) => !m.replaces.length))
					throw new Error("Organized memories must identify their source accounts")
			}
			cache.approved = reviewed
			return { input, documents, draft, reviewed }
		}
		const previous = documents.length
		const previouslySearched = searched.size
		for (const query of reviewed.needs_context) {
			if (searched.has(query)) continue
			searched.add(query)
			beforeRequest()
			addCandidates(await organizationCandidates(engine, anchor, config.neighbors, signal, query))
		}
		if (documents.length === previous && searched.size === previouslySearched)
			throw new Error("Requested context was unavailable; memories remain stored")
	}
}

/** Empty reviewed plans mean no change. Unrelated candidates are never deleted. */
export async function applyMemoryOrganization(
	settings: Settings,
	proposal: OrganizationProposal,
	signal?: AbortSignal,
	engine = markdownMemoryEngine(settings),
) {
	if (proposal.reviewed.needs_context.length) throw new Error("Organization still needs context; no changes applied")
	const anchor = proposal.documents.find((d) => d.record.id === proposal.input.anchor)!
	if (proposal.reviewed.memories.length) {
		await publishRevisions(engine, anchor, proposal.documents, proposal.reviewed, signal, true)
	} else {
		await memoryLock(engine.root, async () => {
			for (const doc of proposal.documents)
				if ((await engine.raw("get", { id: doc.record.id })).hash !== doc.hash)
					throw new Error("A memory changed during organization; prepare it again")
			const ledger = readConsolidation(engine.root)
			ledger.organized = { ...ledger.organized, [anchor.record.id]: publicationDigest(anchor.record) }
			writeConsolidation(engine.root, ledger)
		})
	}
}

export async function processMemoryOrganization(
	settings: Settings,
	signal?: AbortSignal,
	request?: OrganizationRequest,
	beforeRequest: () => void = () => undefined,
	cache: OrganizationDraftCache = {},
	now = Date.now(),
): Promise<boolean> {
	const engine = markdownMemoryEngine(settings)
	cache.active = undefined
	if (readConsolidation(engine.root).transaction) {
		await finishConsolidation(engine, signal, beforeRequest)
		return true
	}
	beforeRequest()
	const page = await engine.run("query", { limit: Number.MAX_SAFE_INTEGER }, { signal })
	const ledger = readConsolidation(engine.root)
	const { items } = await engine.run(
		"get-many",
		{ ids: page.items.filter((m) => !ledger.pending[m.id]).map((m) => m.id) },
		{ signal },
	)
	const target = organizationSettings(settings).targetWords
	const ordered = items
		.filter(
			(d) =>
				!d.diagnostics?.length &&
				ledger.organized?.[d.record.id] !== publicationDigest(d.record) &&
				(cache.deferred?.get(`${engine.root}:${d.record.id}`) ?? 0) <= now,
		)
		.sort((a, b) => {
			const aWords = memoryWordCount(memoryText(a.record)),
				bWords = memoryWordCount(memoryText(b.record))
			return (
				Number(bWords > target) - Number(aWords > target) ||
				bWords - aWords ||
				a.record.id.localeCompare(b.record.id)
			)
		})
	if (!ordered.length) return false
	cache.active = { root: engine.root, id: ordered[0].record.id }
	const proposal = await prepareMemoryOrganization(settings, ordered[0].record.id, {
		signal,
		request,
		beforeRequest,
		cache,
	})
	if (memoryWasPublished(proposal.reviewed)) return true
	beforeRequest()
	if (!memoryWasPublished(proposal.reviewed)) await applyMemoryOrganization(settings, proposal, signal)
	await finishConsolidation(engine, signal, beforeRequest)
	return true
}
