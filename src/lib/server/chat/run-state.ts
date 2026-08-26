import { db, stmts } from "../core/user-db"
import { appendChatRunEvent, createChatRunRecord, finishChatRunRecord } from "../observability/chat-run-history"
import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import { TOOL_TRACE_END, TOOL_TRACE_START } from "@clara/shared"
import { serializeContent, textContent } from "$lib/types/chat"
import type { MessageContent, MessagePart } from "@clara/shared"
import { encodeChatStreamEvent, type ChatContextUsage, type ChatStreamEvent } from "$lib/chat-stream"

const RECENT_RUN_TTL_MS = 10 * 60 * 1000
const COMPACT_SENTINEL = "\n__COMPACT__:"
const ERROR_SENTINEL = "\n__ERROR__:"
const CONTEXT_USAGE_SENTINEL = "\n__CONTEXT__:"

export type ChatRunStatus = "running" | "done" | "error" | "cancelled"

/** A user message persisted to the session and awaiting delivery to a running turn. */
export interface SteeredMessage {
	messageId: number
	content: MessageContent
}

export interface ChatRun {
	id: string
	sessionId: string
	assistantMessageId: number
	// The assistant row created when the run started. Immutable: once a steer splits
	// the assistant message, assistantMessageId moves on but this stays at the root
	// row so stream replays can anchor on it.
	rootAssistantMessageId: number
	abort: AbortController
	streamEvents: ChatStreamEvent[]
	listeners: Set<(event: ChatStreamEvent | null) => void>
	status: ChatRunStatus
	error?: string
	createdAt: number
	updatedAt: number
	persistedAt: number
	persistedLength: number
	assistantContent: string
	// Structured tool_call/tool_result parts accumulated across this turn, persisted
	// alongside the display text so the next turn can replay them as native tool messages.
	toolParts: MessagePart[]
	// Steer messages queued while the run is active; the execution loop drains them at
	// the top of each iteration so the next LLM call sees them.
	steeringQueue: SteeredMessage[]
	// False once the run has produced its terminal answer and is only doing final
	// async bookkeeping. The stream can still be replayed, but new steers must fall
	// back to a fresh turn instead of being accepted and left unanswered.
	acceptingSteers: boolean
}

const runsById = new Map<string, ChatRun>()
const activeRunBySession = new Map<string, ChatRun>()

export type ChatRunCompletionListener = (run: ChatRun, status: ChatRunStatus, error?: string) => void
const completionListeners = new Set<ChatRunCompletionListener>()

/**
 * Subscribe to chat-run completion. Listeners fire synchronously inside finishRun, within the
 * run's user context, with the final persisted assistant content available on `run`. Used to
 * mirror Telegram-backed conversations out to Telegram. Returns an unsubscribe function.
 */
export function onChatRunComplete(listener: ChatRunCompletionListener): () => void {
	completionListeners.add(listener)
	return () => completionListeners.delete(listener)
}

export function cleanupRecentChatRuns() {
	const cutoff = Date.now() - RECENT_RUN_TTL_MS
	for (const [id, run] of runsById) {
		if (run.status !== "running" && run.updatedAt < cutoff) runsById.delete(id)
	}
}

export function getChatRun(runId: string | null, sessionId: string | null): ChatRun | null {
	return runId ? (runsById.get(runId) ?? null) : sessionId ? (activeRunBySession.get(sessionId) ?? null) : null
}

export function hasRunningChatRun(sessionId: string): boolean {
	return activeRunBySession.get(sessionId)?.status === "running"
}

export function getSteerableChatRun(sessionId: string): ChatRun | null {
	const run = activeRunBySession.get(sessionId)
	return run?.status === "running" && run.acceptingSteers ? run : null
}

export function abortChatRun(run: ChatRun): boolean {
	if (run.status !== "running") return false
	run.abort.abort()
	return true
}

/** Queue a persisted user message for delivery to a running turn (see drainSteeringQueue). */
export function enqueueSteer(run: ChatRun, message: SteeredMessage): void {
	run.steeringQueue.push(message)
}

/** Remove and return every queued steer message. Safe to call when the queue is empty. */
export function drainSteeringQueue(run: ChatRun): SteeredMessage[] {
	if (run.steeringQueue.length === 0) return []
	return run.steeringQueue.splice(0, run.steeringQueue.length)
}

/**
 * Finalize the run's current assistant row and create a fresh one after a steer.
 * Returns the new row's id. If the current row received no content and no tool parts
 * yet, it is deleted instead — an empty Clara bubble between the user message and the
 * steer would be noise in the transcript.
 */
export function splitAssistantMessage(run: ChatRun): number {
	if (!run.sessionId) throw new Error("Cannot split the assistant message of an ephemeral chat run")
	const now = Date.now()
	if (run.assistantMessageId > 0 && run.assistantContent.trim() === "" && run.toolParts.length === 0) {
		stmts.deleteMessage.run(run.assistantMessageId)
	}
	const inserted = stmts.insertMessage.run(run.sessionId, "assistant", serializeContent(textContent("")), now)
	const newId = inserted.lastInsertRowid as number
	stmts.bumpSession.run(now, run.sessionId)
	run.assistantMessageId = newId
	run.assistantContent = ""
	run.toolParts = []
	run.persistedLength = 0
	run.persistedAt = now
	return newId
}

export function emitRunSteer(run: ChatRun, deliveredIds: number[], newAssistantMessageId: number) {
	emitRunEvent(run, { type: "steer", deliveredIds, assistantMessageId: newAssistantMessageId }, "steer", {
		deliveredIds,
		assistantMessageId: newAssistantMessageId,
	})
}

export function emitRunText(run: ChatRun, text: string) {
	emitRunEvent(run, { type: "text", text }, "chunk", { text })
}

export function emitRunContextUsage(run: ChatRun, usage: ChatContextUsage) {
	emitRunEvent(run, { type: "context", usage }, "context_usage", usage)
}

export function emitRunCompact(run: ChatRun, payload: string) {
	emitRunEvent(run, { type: "compact", payload }, "compact", { payload })
}

export function emitRunError(run: ChatRun, error: string) {
	emitRunEvent(run, { type: "error", error }, "error", { error })
}

function emitRunEvent(run: ChatRun, event: ChatStreamEvent, historyType: string, historyPayload: unknown) {
	run.streamEvents.push(event)
	run.updatedAt = Date.now()
	appendChatRunEvent(run.id, historyType, historyPayload)
	for (const listener of run.listeners) {
		try {
			listener(event)
		} catch {
			run.listeners.delete(listener)
		}
	}
}

export function finishRun(run: ChatRun, status: ChatRunStatus, errorMessage?: string) {
	run.acceptingSteers = false
	run.status = status
	run.error = errorMessage
	run.updatedAt = Date.now()
	if (run.steeringQueue.length > 0) {
		// Steers queued after the run's final decision were not delivered to this turn;
		// they are persisted and shape the next one. Record that for observability.
		emitChatActivity(run, "chat.steer.deferred", { count: run.steeringQueue.length })
	}
	if (
		run.sessionId &&
		run.assistantMessageId > 0 &&
		run.assistantMessageId !== run.rootAssistantMessageId &&
		run.assistantContent.trim() === "" &&
		run.toolParts.length === 0
	) {
		// A steer split the assistant message but the run ended before the fresh row
		// received any content: delete it so no empty bubble trails the transcript.
		// (The pre-split root row is left as-is — an empty root is pre-existing behavior.)
		stmts.deleteMessage.run(run.assistantMessageId)
	}
	finishChatRunRecord(run.id, status, run.assistantContent.slice(0, 500) || null, errorMessage ?? null)
	activeRunBySession.delete(run.sessionId)
	for (const listener of run.listeners) {
		try {
			listener(null)
		} catch {
			// A failing listener must not prevent the remaining listeners from being notified.
		}
	}
	run.listeners.clear()
	for (const listener of completionListeners) {
		try {
			listener(run, status, errorMessage)
		} catch {
			// A failing completion listener must not affect the run or the other listeners.
		}
	}
}

export function emitChatActivity(run: ChatRun, type: string, event: Record<string, unknown> = {}) {
	emitActivity({
		type,
		scope: "chat",
		runId: run.id,
		sessionId: run.sessionId || undefined,
		assistantMessageId: run.assistantMessageId || undefined,
		userId: currentUserId(),
		...event,
	})
}

function assistantMessageContent(text: string, toolParts: MessagePart[]): MessageContent {
	const parts: MessagePart[] = []
	const usedTools = new Set<number>()
	let cursor = 0

	while (cursor < text.length) {
		const start = text.indexOf(TOOL_TRACE_START, cursor)
		if (start < 0) break
		const end = text.indexOf(TOOL_TRACE_END, start + TOOL_TRACE_START.length)
		if (end < 0) break
		if (start > cursor) parts.push({ type: "text", text: text.slice(cursor, start) })

		const traceEnd = end + TOOL_TRACE_END.length
		const trace = text.slice(start + TOOL_TRACE_START.length, end)
		const header = /^\s*Tool (call|result): `([^`]+)`/.exec(trace)
		const expectedType = header?.[1] === "call" ? "tool_call" : header?.[1] === "result" ? "tool_result" : null
		const toolIndex =
			expectedType && header
				? toolParts.findIndex(
						(part, index) => !usedTools.has(index) && part.type === expectedType && part.name === header[2],
					)
				: -1
		if (toolIndex >= 0) {
			parts.push(toolParts[toolIndex])
			usedTools.add(toolIndex)
		} else {
			// Never discard an unrecognized or not-yet-paired trace during an
			// intermediate persist; a later persist can pair it once the tool part exists.
			parts.push({ type: "text", text: text.slice(start, traceEnd) })
		}
		cursor = traceEnd
	}
	if (cursor < text.length) parts.push({ type: "text", text: text.slice(cursor) })
	toolParts.forEach((part, index) => {
		if (!usedTools.has(index)) parts.push(part)
	})
	return { version: 2, parts }
}

export function persistAssistant(run: ChatRun, content: string) {
	run.assistantContent = content
	run.persistedLength = content.length
	const now = Date.now()
	run.persistedAt = now
	db.transaction(() => {
		stmts.updateMessageContent.run(
			serializeContent(assistantMessageContent(content, run.toolParts)),
			run.assistantMessageId,
		)
		stmts.bumpSession.run(now, run.sessionId)
	})()
}

export function maybePersistAssistant(run: ChatRun, content: string) {
	run.assistantContent = content
	if (content.length - run.persistedLength < 512 && Date.now() - run.persistedAt < 1000) return
	persistAssistant(run, content)
}

export function streamChatRun(run: ChatRun, structured = false): Response {
	const encoder = new TextEncoder()
	let listener: ((event: ChatStreamEvent | null) => void) | null = null
	const stream = new ReadableStream({
		start(controller) {
			let closed = false
			const write = (event: ChatStreamEvent | null) => {
				if (closed) return
				if (!event && run.status !== "running") {
					closed = true
					try {
						controller.close()
					} catch {
						// Stream may already be closed (client disconnected); closing again is a no-op we can ignore.
					}
					return
				}
				if (!event) return
				const payload = structured ? encodeChatStreamEvent(event) : encodeLegacyChatStreamEvent(event)
				if (!payload) return
				try {
					controller.enqueue(encoder.encode(payload))
				} catch {
					closed = true
				}
			}
			for (const event of run.streamEvents) write(event)
			if (run.status !== "running") {
				write(null)
				return
			}
			listener = write
			run.listeners.add(listener)
		},
		cancel() {
			if (listener) run.listeners.delete(listener)
		},
	})

	return new Response(stream, {
		headers: {
			"Content-Type": structured ? "application/x-ndjson; charset=utf-8" : "text/plain; charset=utf-8",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
			"X-Chat-Run-Id": run.id,
			"X-Assistant-Message-Id": String(run.assistantMessageId),
			"X-Chat-Original-Assistant-Message-Id": String(run.rootAssistantMessageId),
		},
	})
}

function encodeLegacyChatStreamEvent(event: ChatStreamEvent): string | null {
	if (event.type === "text") return event.text
	if (event.type === "context") {
		return `${CONTEXT_USAGE_SENTINEL}${Buffer.from(JSON.stringify(event.usage)).toString("base64")}\n`
	}
	if (event.type === "compact") return `${COMPACT_SENTINEL}${event.payload}`
	if (event.type === "error") return `${ERROR_SENTINEL}${event.error}`
	// Steer events have no legacy representation; stale clients simply don't see them.
	return null
}

export function createEphemeralChatRun(): ChatRun {
	const run = createChatRun("", 0)
	activeRunBySession.delete("")
	return run
}

export function createPersistentChatRun(sessionId: string): ChatRun {
	const now = Date.now()
	const inserted = db.transaction(() => {
		const result = stmts.insertMessage.run(sessionId, "assistant", serializeContent(textContent("")), now)
		stmts.bumpSession.run(now, sessionId)
		return result
	})()
	return createChatRun(sessionId, inserted.lastInsertRowid as number)
}

function createChatRun(sessionId: string, assistantMessageId: number): ChatRun {
	const now = Date.now()
	const run: ChatRun = {
		id: crypto.randomUUID(),
		sessionId,
		assistantMessageId,
		rootAssistantMessageId: assistantMessageId,
		abort: new AbortController(),
		streamEvents: [],
		listeners: new Set(),
		status: "running",
		createdAt: now,
		updatedAt: now,
		persistedAt: now,
		persistedLength: 0,
		assistantContent: "",
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: true,
	}
	runsById.set(run.id, run)
	if (sessionId) activeRunBySession.set(sessionId, run)
	createChatRunRecord({
		id: run.id,
		title: sessionId ? `Chat ${sessionId}` : "Ephemeral chat",
		refId: sessionId || null,
	})
	return run
}
