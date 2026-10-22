import { createHash } from "node:crypto"
import { runtimeJson, normalizeContent } from "@clara/shared"
import type OpenAI from "openai"
import { chatStore } from "../chat/file-store"
import { isInternalSessionMetadata, isInnerThoughtMetadata } from "../chat/internal-sessions"
import { tagMessageReference } from "../chat/message-projection"
import type { ToolContext } from "../tools/types"
import { currentUserId } from "../core/users"
import { parseToolCallArguments } from "../llm/tool-call-history"

export interface ThoughtSource {
	userId: string
	sessionId: string
	messageId: number
	callId: string
	promptHash: string
}
export interface InnerThought {
	source: ThoughtSource
	status: "active" | "returned" | "terminated" | "source_missing" | "paused"
	lastRunId?: string
	lastOutputHash?: string
	repetitions?: number
	failures?: number
	pauseReason?: string
}
interface Contribution {
	id: string
	source: ThoughtSource
	anchorId: number
	text: string
	createdAt: number
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex")
export function thoughtState(sessionId: string, files = chatStore("clara")): InnerThought | null {
	const row = files.session(sessionId)
	if (!isInnerThoughtMetadata(row?.meta)) return null
	return (files.read(sessionId)?.metadata.meta.innerThought as InnerThought) ?? null
}
export function updateThought(id: string, patch: Partial<InnerThought>, files = chatStore("clara")): void {
	files.update(id, (chat) => {
		const state = chat.metadata.meta.innerThought as InnerThought
		Object.assign(state, patch)
		if (["returned", "terminated", "source_missing"].includes(state.status)) chat.metadata.archived_at = Date.now()
		chat.metadata.updated_at = Date.now()
	})
}
export function sourcePrompt(source: ThoughtSource, files = chatStore(source.userId)): string | null {
	const row = files.session(source.sessionId)
	if (row?.archived_at !== null) return null
	const message = files.messages(source.sessionId, { includeStreaming: true }).find((m) => m.id === source.messageId)
	const call = message?.content.parts.find((p) => p.type === "tool_call" && p.id === source.callId)
	if (call?.type !== "tool_call") return null
	let args = call.args
	if (typeof args === "string") {
		try {
			args = parseToolCallArguments(args)
		} catch {
			return null
		}
	}
	if (!args || typeof args !== "object" || Array.isArray(args)) return null
	const field = call.name === "inner_thought_start" ? "content" : call.name === "call_subconcious" ? "prompt" : null
	const content = field ? (args as Record<string, unknown>)[field] : undefined
	return typeof content === "string" && hash(content) === source.promptHash ? content : null
}
export function startThought(content: string, ctx: ToolContext): string {
	const sourceFiles = chatStore()
	const session = ctx.sessionId ? sourceFiles.session(ctx.sessionId) : null
	if (!session || isInternalSessionMetadata(session.meta) || !ctx.messageId || !ctx.invocationId)
		throw new Error(
			"Put an inner thought aside from a foreground conversation using <inner-thought>your thought</inner-thought>.",
		)
	const source: ThoughtSource = {
		userId: currentUserId(),
		sessionId: session.id,
		messageId: ctx.messageId,
		callId: ctx.invocationId.slice(ctx.invocationId.lastIndexOf(":") + 1),
		promptHash: hash(content),
	}
	if (sourcePrompt(source, sourceFiles) === null)
		throw new Error("The originating action is no longer present in this chat.")
	const id = `inner_${hash(`${source.userId}:${ctx.invocationId}`).slice(0, 40)}`
	const files = chatStore("clara")
	if (!files.session(id))
		files.create({
			format: 1,
			id,
			name: "Private thought",
			name_source: "manual",
			created_at: Date.now(),
			updated_at: Date.now(),
			agent_id: null,
			archived_at: null,
			meta: {
				system: { kind: "inner_thought", ownerUserId: "clara" },
				innerThought: { source, status: "active" },
			},
		})
	if (!files.messages(id).length) files.appendMessage(id, "user", normalizeContent(content))
	return id
}

/** The source chat's own metadata is the durable, idempotent delivery record. */
export function returnThought(sessionId: string, text: string): void {
	const state = thoughtState(sessionId)
	if (!state) throw new Error("Bring-forward is available only inside a thought-specific private session.")
	if (state.status === "returned") return
	if (state.status !== "active") throw new Error("This thought session is no longer active.")
	if (sourcePrompt(state.source) === null) {
		updateThought(sessionId, { status: "source_missing" })
		throw new Error(
			"The source conversation or originating action was removed. This private session was archived; nothing was sent elsewhere.",
		)
	}
	const sourceFiles = chatStore(state.source.userId)
	sourceFiles.update(state.source.sessionId, (chat) => {
		const entries = (chat.metadata.meta.innerContributions ?? []) as Contribution[]
		if (entries.some((entry) => entry.id === sessionId)) return
		const anchorId = chat.messages.at(-1)?.id ?? state.source.messageId
		chat.metadata.meta.innerContributions = [
			...entries,
			{ id: sessionId, source: state.source, anchorId, text, createdAt: Date.now() },
		]
	})
	updateThought(sessionId, { status: "returned" })
}

/** Request-only observations: never user speech, a separate transport transcript, or compaction input. */
export function innerObservations(sessionId: string, files = chatStore()): OpenAI.Chat.ChatCompletionMessageParam[] {
	const chat = files.read(sessionId)
	if (!chat) return []
	const entries = (chat.metadata.meta.innerContributions ?? []) as Contribution[]
	return entries
		.filter(
			(entry) => sourcePrompt(entry.source, files) !== null && chat.messages.some((m) => m.id === entry.anchorId),
		)
		.map((entry) =>
			tagMessageReference(
				{
					role: "system",
					name: "clara_inner_reflection",
					content: `<clara_inner_reflection>\n${runtimeJson({ id: entry.id, memory: false, thought: entry.text })}\n</clara_inner_reflection>`,
				},
				{ sessionId, messageId: entry.anchorId },
			),
		)
}
