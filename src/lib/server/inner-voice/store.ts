import { runtimeJson } from "@clara/shared"
import type OpenAI from "openai"
import { setTimeout as sleep } from "node:timers/promises"
import { chatStore } from "../chat/file-store"
import type { FileChatMessage } from "../chat/markdown"
import { conversationStateQuery } from "../chat/state-engine.ts"
import { GoTransportError } from "../core/go-engine"
import { tagMessageReference } from "../chat/message-projection"
import type { ToolContext } from "../tools/types"
import { currentUserId } from "../core/users"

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
function query<T>(command: string, fields: Record<string, unknown> = {}, files = chatStore("clara")): T {
	return conversationStateQuery("thought", { directory: files.directory, now: Date.now(), ...fields, command }, () =>
		files.notifyNativeSessionChange(),
	)
}
function bound(id: string, files = chatStore("clara")) {
	const state = thoughtState(id, files)
	const origin = state?.source ? chatStore(state.source.userId) : undefined
	return {
		id,
		observedSource: state?.source,
		observedRunId: state?.lastRunId ?? null,
		sourceDirectory: origin?.directory,
		live: origin?.streamingSnapshot(state!.source.sessionId),
	}
}
export function thoughtState(id: string, files = chatStore("clara")): InnerThought | null {
	return query("state", { id }, files)
}
export function updateThought(id: string, patch: Partial<InnerThought>, files = chatStore("clara")): void {
	query(
		"update",
		{
			id,
			patch,
			unset: Object.entries(patch)
				.filter(([, value]) => value === undefined)
				.map(([key]) => key),
		},
		files,
	)
}
export function sourcePrompt(source: ThoughtSource, files = chatStore(source.userId)): string | null {
	return query("source", { source, live: files.streamingSnapshot(source.sessionId) }, files)
}
export function startThought(content: string, ctx: ToolContext, recovering = false): string {
	const origin = chatStore(),
		files = chatStore("clara")
	const fields = {
		content,
		recovering,
		sessionId: ctx.sessionId,
		messageId: ctx.messageId,
		invocationId: ctx.invocationId,
		userId: currentUserId(),
		sourceDirectory: origin.directory,
		live: ctx.sessionId ? origin.streamingSnapshot(ctx.sessionId) : undefined,
		now: Date.now(),
	}
	query("prepare-start", fields, files)
	const id = query<string>("start", fields, files)
	// Memory preparation already coalesces by conversation and source hashes;
	// a recovered creation receipt must also reach that existing subscription.
	files.notifyNativeSessionChange(id)
	return id
}
export function returnThought(id: string, text: string): void {
	const fields = bound(id)
	query("return", { ...fields, text })
	if (fields.observedSource) chatStore(fields.observedSource.userId).notifyNativeSessionChange()
}
export function thoughtSessions(): { id: string; status: InnerThought["status"]; reason?: string }[] {
	return query("list")
}
export async function resumeThought(id: string): Promise<void> {
	const fields = await persistThought(() => bound(id))
	await persistThought((recovering) =>
		query("resume", {
			...fields,
			recovering,
			live: fields.observedSource
				? chatStore(fields.observedSource.userId).streamingSnapshot(fields.observedSource.sessionId)
				: undefined,
		}),
	)
}
export function terminateThought(id: string): void {
	query("terminate", { id })
}
export function thoughtSourceContext(id: string): string {
	return query("source-context", bound(id))
}
export function thoughtCandidates(): string[] {
	return query("candidates")
}
export function prepareThought(id: string): {
	messages: Pick<FileChatMessage, "id" | "role" | "content">[]
	newThoughtMessageId?: number
	previous: InnerThought
} | null {
	return query("prepare", bound(id))
}
export function completeThought(
	id: string,
	previous: InnerThought,
	run: { id: string; status: string; assistantContent: string; toolParts: unknown[] },
): void {
	query("completion", {
		id,
		previous,
		runId: run.id,
		status: run.status,
		text: run.assistantContent,
		hasTools: !!run.toolParts.length,
	})
}
/** Accepted tools wait for recoverable storage without blocking unrelated Core work. */
export async function persistThought<T>(work: (recovering: boolean) => T, signal?: AbortSignal): Promise<T> {
	let reported = false
	for (;;) {
		try {
			return work(reported)
		} catch (error) {
			if (
				!(error instanceof GoTransportError && error.recoverable) &&
				!(error instanceof Error && (error as Error & { storage?: boolean }).storage)
			)
				throw error
			if (!reported) console.warn("Private thought work retained; waiting for storage recovery.", error)
			reported = true
			await sleep(250, undefined, { signal })
		}
	}
}
/** Native selection remains request-only; Core retains the existing presentation/reference tags. */
export function innerObservations(sessionId: string, files = chatStore()): OpenAI.Chat.ChatCompletionMessageParam[] {
	const entries = query<{ id: string; text: string; anchorId: number }[]>(
		"observations",
		{ id: sessionId, live: files.streamingSnapshot(sessionId) },
		files,
	)
	return entries.map((entry) =>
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
