import type OpenAI from "openai"
import type { Settings } from "@clara/shared"
import { createLLMClient, createChatCompletion, fetchModelContextWindow } from "../integrations/llm"
import { budgetModelRequest } from "../chat/model-request"
import { resolveAgent } from "../instructions/agents"
import { MAGI_REVIEWERS, magiVerdict, parseMagiVote } from "../instructions/magi"
import { llmString } from "../llm/strings"
import { digest } from "./record-digest"
import { errorMessage } from "@clara/shared"
import { parseRevisionPlan, type RevisionPlan } from "./revision-model"
import { revisionResponseFormat } from "./revision-schema"

export type MemoryPublisher = (plan: RevisionPlan) => Promise<{ ids: string[] }>
const published = new WeakSet<RevisionPlan>()
export const memoryWasPublished = (plan: RevisionPlan) => published.has(plan)

type Tool = OpenAI.Chat.ChatCompletionTool
interface ScopedState {
	key?: string
	messages?: OpenAI.Chat.ChatCompletionMessageParam[]
	pending?: OpenAI.Chat.ChatCompletionMessageFunctionToolCall
}
export interface MemoryAgentState extends ScopedState {
	review?: { key: string; responses: { agent: string; response: string }[]; publisher: ScopedState }
}
class InterruptedMemoryAgent extends Error {
	constructor(readonly reason: unknown) {
		super("Memory inference/publication interrupted; its state remains available")
	}
}
interface Scope {
	tools: Tool[]
	run(name: string, args: Record<string, unknown>): Promise<unknown>
	done(): boolean
}
/** This loop has no registry, discovery, context template, or implicit capabilities. */
async function scopedAgent(
	settings: Settings,
	instructions: string,
	input: string,
	scope: Scope,
	signal?: AbortSignal,
	temperature?: number,
	state: ScopedState = {},
) {
	const contextWindow = await fetchModelContextWindow(
		settings.llmBaseUrl,
		settings.llmApiKey,
		settings.defaultModel,
		signal ?? new AbortController().signal,
	)
	const key = digest({ instructions, input, tools: scope.tools })
	if (state.key !== key) {
		state.key = key
		state.messages = [
			{ role: "system", content: instructions },
			{ role: "user", content: input },
		]
		state.pending = undefined
	}
	const messages = state.messages!
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey, "normal")
	while (!scope.done()) {
		signal?.throwIfAborted()
		if (!state.pending) {
			const request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
				model: settings.defaultModel,
				messages,
				tools: scope.tools,
				tool_choice: "required",
				parallel_tool_calls: false,
				stream: false,
				reasoning_effort: "xhigh",
				temperature,
			}
			budgetModelRequest(request, { contextWindow })
			const reply = await createChatCompletion(client, request, { signal, maxRetries: 0 })
			const choice = reply.choices[0],
				call = choice?.message.tool_calls?.[0]
			if (!choice || !["stop", "tool_calls"].includes(choice.finish_reason) || call?.type !== "function")
				throw new Error("Memory agent did not return a complete tool submission; source memories remain stored")
			state.pending = call
			messages.push({ role: "assistant", content: choice.message.content, tool_calls: [call] })
		}
		const call = state.pending
		let result: unknown
		try {
			if (!scope.tools.some((t) => t.type === "function" && t.function.name === call.function.name))
				throw new Error(`Tool ${call.function.name} is unavailable in this agent`)
			result = await scope.run(
				call.function.name,
				JSON.parse(call.function.arguments || "{}") as Record<string, unknown>,
			)
		} catch (error) {
			if (error instanceof InterruptedMemoryAgent) throw error.reason
			result = { ok: false, error: errorMessage(error) }
		}
		messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) })
		state.pending = undefined
	}
}

/** Only the memory-worker caller can supply this publication capability. */
async function memoryMagi(
	settings: Settings,
	material: string,
	plan: RevisionPlan,
	publish: MemoryPublisher,
	signal: AbortSignal | undefined,
	state: MemoryAgentState,
) {
	const { runAgentJob } = await import("../tools/workflows/runtime")
	const key = digest({ material, plan })
	if (state.review?.key !== key) state.review = { key, responses: [], publisher: {} }
	const reviews = (state.review.responses = state.review.responses.filter((review) => parseMagiVote(review.response)))
	for (const agent of MAGI_REVIEWERS) {
		if (reviews.some((review) => review.agent === agent)) continue
		reviews.push({ agent, response: await runAgentJob(material, { agent, signal, reasoningEffort: "xhigh" }) })
	}
	reviews.sort(
		(a, b) =>
			MAGI_REVIEWERS.indexOf(a.agent as (typeof MAGI_REVIEWERS)[number]) -
			MAGI_REVIEWERS.indexOf(b.agent as (typeof MAGI_REVIEWERS)[number]),
	)
	const expected = magiVerdict(reviews.map((r) => ({ ok: true, text: r.response })))
	if (!expected.ok) throw new Error(expected.text)
	if (expected.data?.decision !== "approve") {
		const feedback = await runAgentJob(JSON.stringify({ reviews }), {
			agent: "magi",
			signal,
			reasoningEffort: "xhigh",
		})
		const decision = [...feedback.matchAll(/CONSENSUS:\s*(approve|reject|error)/gi)].at(-1)?.[1]?.toLowerCase()
		if (decision !== "reject") throw new Error("MAGI's verdict did not match the independent reviewer votes")
		return { ok: false, feedback, reviews }
	}
	const agent = await resolveAgent("magi", { skills: false })
	if (!agent) throw new Error("MAGI agent not found")
	let receipt: { ids: string[] } | undefined
	await scopedAgent(
		settings,
		agent.systemPrompt,
		JSON.stringify({ reviews, proposal: plan }),
		{
			tools: [
				{
					type: "function",
					function: {
						name: "memory_publish",
						description:
							"Publish this exact approved proposal as one recoverable memory transaction. Return its confirmed receipt.",
						parameters: { type: "object", properties: {}, additionalProperties: false },
					},
				},
			],
			done: () => !!receipt,
			run: async () => {
				try {
					receipt = await publish(plan)
					return {
						ok: true,
						saved: true,
						message: "MAGI approved and published the memory proposal.",
						...receipt,
					}
				} catch (error) {
					throw new InterruptedMemoryAgent(error)
				}
			},
		},
		signal,
		agent.temperature,
		state.review.publisher,
	)
	if (!receipt) throw new Error("MAGI did not publish the approved memory proposal")
	return { ok: true, saved: true, message: "MAGI approved and published the memory proposal.", ...receipt }
}

/** The worker's sole saving capability is a suggestion reviewed and saved by MAGI. */
export async function memoryAgent(
	settings: Settings,
	instructions: string,
	input: object,
	accounts: { id: string }[],
	publish: MemoryPublisher,
	signal?: AbortSignal,
	state: MemoryAgentState = {},
): Promise<RevisionPlan> {
	let result: RevisionPlan | undefined
	const incoming = "incoming" in input ? (input.incoming as { id: string }) : undefined
	const discardIncoming = incoming && !("focus" in input)
	const schema = revisionResponseFormat(accounts, discardIncoming ? incoming : undefined).json_schema.schema
	const parameters = {
		...schema,
		properties: { ...schema.properties, rationale: { type: "string" } },
		required: [...schema.required, "rationale"],
	}
	await scopedAgent(
		settings,
		instructions + "\n\n" + llmString("memory.agent.instructions"),
		JSON.stringify(input),
		{
			tools: [
				{
					type: "function",
					function: {
						name: "suggest_memory",
						description:
							"Submit the complete memory proposal and its rationale to MAGI. MAGI publishes approved proposals. Refine and resubmit after rejection. Request missing context in needs_context without publishing.",
						parameters,
					},
				},
			],
			done: () => !!result,
			run: async (_name, args) => {
				const proposal = parseRevisionPlan(
					JSON.stringify({
						memories: args.memories,
						discard: args.discard ?? [],
						needs_context: args.needs_context ?? [],
					}),
				)
				const ids = new Set(accounts.map((account) => account.id))
				if (proposal.memories.some((memory) => memory.replaces.some((id) => !ids.has(id))))
					throw new Error("A proposal can replace only supplied source memories")
				if (proposal.discard.some((d) => !ids.has(d.id) && (!discardIncoming || incoming.id !== d.id)))
					throw new Error("A proposal can discard only supplied memories")
				if (
					incoming &&
					!proposal.memories.length &&
					!proposal.discard.some((d) => d.id === incoming.id) &&
					!proposal.needs_context.length
				)
					throw new Error("The incoming account needs a complete proposed memory")
				if ("anchor" in input && proposal.memories.some((memory) => !memory.replaces.length))
					throw new Error("Organized memories must identify their source accounts")
				if (proposal.needs_context.length) {
					result = proposal
					return { ok: false, needs_context: proposal.needs_context }
				}
				try {
					const verdict = await memoryMagi(
						settings,
						llmString("memory.organization.proposal", {
							material: JSON.stringify({ ...input, proposed: proposal, rationale: args.rationale }),
						}),
						proposal,
						publish,
						signal,
						state,
					)
					if (verdict.ok) {
						result = proposal
						published.add(proposal)
					}
					return verdict
				} catch (error) {
					throw new InterruptedMemoryAgent(error)
				}
			},
		},
		signal,
		undefined,
		state,
	)
	if (!result) throw new Error("Memory processing ended without a reviewed submission")
	return result
}
