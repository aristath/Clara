import { db, stmts } from "../core/user-db"
import { createChatRunRecord, finishChatRunRecord } from "../observability/chat-run-history"
import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import { formatToolCallTrace, formatToolResultTrace } from "@clara/shared"
import { serializeContent, textContent } from "$lib/types/chat"
import type { MessageContent, MessagePart, ToolCallPart, ToolResultPart } from "@clara/shared"
import { encodeChatStreamEvent, type ChatContextUsage, type ChatStreamEvent } from "$lib/chat-stream"

const RECENT_RUN_TTL_MS = 10 * 60 * 1000
const MESSAGE_FLUSH_DELAY_MS = 50
const MESSAGE_FLUSH_MAX_CHARS = 512
const COMPACT_SENTINEL = "\n__COMPACT__:"
const ERROR_SENTINEL = "\n__ERROR__:"
const CONTEXT_USAGE_SENTINEL = "\n__CONTEXT__:"

export type ChatRunStatus = "running" | "done" | "error" | "cancelled"
type MessageStreamEvent = Extract<ChatStreamEvent, { type: "text" | "tool_call" | "tool_result" | "image" | "audio" }>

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
	/** First run event owned by the current assistant row (moves after a steer split). */
	messageEventStart: number
	listeners: Set<(event: ChatStreamEvent | null, eventIndex?: number) => void>
	status: ChatRunStatus
	error?: string
	createdAt: number
	updatedAt: number
	/** Text already committed to the canonical message row. */
	assistantContent: string
	/** Content waiting for the next bounded database flush; never replayed or broadcast early. */
	pendingMessageEvents: MessageStreamEvent[]
	pendingMessageFlush: ReturnType<typeof setTimeout> | null
	// Structured tool activity owned by the current assistant row. The ordered
	// committed streamEvents ledger is the message-row projection source; this list lets row-split
	// cleanup distinguish a tool-only response from an untouched placeholder.
	toolParts: (ToolCallPart | ToolResultPart)[]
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
 * mirror completed conversations to external delivery surfaces. Returns an unsubscribe function.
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

export function getActiveOrRecentChatRun(sessionId: string): ChatRun | null {
	const active = activeRunBySession.get(sessionId)
	if (active) return active
	const row = db
		.prepare(`SELECT id FROM chat_run_records WHERE ref_id = ? ORDER BY rowid DESC LIMIT 1`)
		.get(sessionId) as { id: string } | undefined
	return row ? (runsById.get(row.id) ?? null) : null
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
	void import("../tools/jobs/service")
		.then(({ cancelRunToolJobs }) => cancelRunToolJobs(run.id))
		.catch((error: unknown) => console.error("Run tool-job cancellation failed:", error))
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
	cancelPendingMessageFlush(run)
	const pending = run.pendingMessageEvents
	const hasContent = assistantHasContent(run, pending)
	const now = Date.now()
	const newId = db.transaction(() => {
		if (run.assistantMessageId > 0 && !hasContent) {
			stmts.deleteMessage.run(run.assistantMessageId)
		} else if (run.assistantMessageId > 0) {
			persistAssistantRow(run, pending)
			stmts.finalizeMessage.run(now, run.assistantMessageId)
		}
		const inserted = stmts.insertStreamingMessage.run(
			run.sessionId,
			"assistant",
			serializeContent(textContent("")),
			now,
		)
		stmts.bumpSession.run(now, run.sessionId)
		return inserted.lastInsertRowid as number
	})()
	if (hasContent) commitPendingMessageEvents(run, pending)
	else run.pendingMessageEvents = []
	return reanchorAssistantMessage(run, newId, now)
}

/** Point an active run at an assistant row created transactionally elsewhere. */
export function reanchorAssistantMessage(run: ChatRun, newId: number, now = Date.now()): number {
	if (run.pendingMessageEvents.length > 0) throw new Error("Cannot reanchor a run with pending assistant content")
	cancelPendingMessageFlush(run)
	run.assistantMessageId = newId
	run.assistantContent = ""
	run.pendingMessageEvents = []
	run.toolParts = []
	run.messageEventStart = run.streamEvents.length
	run.updatedAt = now
	return newId
}

export function emitRunSteer(run: ChatRun, deliveredIds: number[], newAssistantMessageId: number) {
	emitRunEvent(run, { type: "steer", deliveredIds, assistantMessageId: newAssistantMessageId })
}

export function emitRunText(run: ChatRun, text: string) {
	if (text === "") return
	if (!run.sessionId) {
		commitMessageEvents(run, [{ type: "text", text }])
		return
	}
	const previous = run.pendingMessageEvents.at(-1)
	if (previous?.type === "text") previous.text += text
	else run.pendingMessageEvents.push({ type: "text", text })
	if (pendingTextLength(run) >= MESSAGE_FLUSH_MAX_CHARS) flushPendingMessageEvents(run)
	else schedulePendingMessageFlush(run)
}

/** Append and stream a tool block at the exact point where execution produced it. */
export function emitRunParts(run: ChatRun, parts: MessageStreamEvent[]) {
	if (!run.sessionId) {
		commitMessageEvents(run, parts)
		return
	}
	run.pendingMessageEvents.push(...parts)
	flushPendingMessageEvents(run)
}

export function emitRunContextUsage(run: ChatRun, usage: ChatContextUsage) {
	emitRunEvent(run, { type: "context", usage })
}

export function emitRunCompact(run: ChatRun, commit: { snapshotId: number; summaryMessageIds: number[] }) {
	emitRunEvent(run, { type: "context_snapshot_committed", ...commit })
}

export function emitRunError(run: ChatRun, error: string) {
	emitRunEvent(run, { type: "error", error })
}

export function emitRunNotice(run: ChatRun, text: string) {
	emitRunEvent(run, { type: "notice", text })
}

function emitRunEvent(run: ChatRun, event: ChatStreamEvent) {
	flushPendingMessageEvents(run)
	run.streamEvents.push(event)
	const eventIndex = run.streamEvents.length - 1
	run.updatedAt = Date.now()
	broadcastRunEvent(run, event, eventIndex)
}

function broadcastRunEvent(run: ChatRun, event: ChatStreamEvent, eventIndex: number): void {
	for (const listener of run.listeners) {
		try {
			listener(event, eventIndex)
		} catch {
			run.listeners.delete(listener)
		}
	}
}

export function finishRun(run: ChatRun, status: ChatRunStatus, errorMessage?: string) {
	cancelPendingMessageFlush(run)
	const pending = run.pendingMessageEvents
	const hasContent = assistantHasContent(run, pending)
	const finishedAt = Date.now()
	if (run.steeringQueue.length > 0) {
		// Steers queued after the run's final decision were not delivered to this turn;
		// they are persisted and shape the next one. Record that for observability.
		emitChatActivity(run, "chat.steer.deferred", { count: run.steeringQueue.length })
	}
	const finishPersistedRun = () => {
		if (run.assistantMessageId > 0) {
			if (hasContent) {
				persistAssistantRow(run, pending)
				stmts.finalizeMessage.run(finishedAt, run.assistantMessageId)
			} else {
				stmts.deleteMessage.run(run.assistantMessageId)
			}
			stmts.bumpSession.run(finishedAt, run.sessionId)
		}
		finishChatRunRecord(run.id, status, errorMessage ?? null)
	}
	if (run.sessionId) db.transaction(finishPersistedRun)()
	else finishPersistedRun()
	if (hasContent) commitPendingMessageEvents(run, pending)
	else run.pendingMessageEvents = []
	run.acceptingSteers = false
	run.status = status
	run.error = errorMessage
	run.updatedAt = finishedAt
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

function assistantMessageContent(run: ChatRun, pending: MessageStreamEvent[] = []): MessageContent {
	const parts: MessagePart[] = []
	for (const event of [...run.streamEvents.slice(run.messageEventStart), ...pending]) {
		if (event.type === "text") {
			const previous = parts.at(-1)
			if (previous?.type === "text") previous.text += event.text
			else if (event.text) parts.push({ type: "text", text: event.text })
		} else if (
			event.type === "tool_call" ||
			event.type === "tool_result" ||
			event.type === "image" ||
			event.type === "audio"
		) {
			parts.push(event)
		}
	}
	return { version: parts.some((part) => part.type === "tool_call" || part.type === "tool_result") ? 2 : 1, parts }
}

function schedulePendingMessageFlush(run: ChatRun): void {
	if (run.pendingMessageFlush) return
	run.pendingMessageFlush = setTimeout(() => {
		run.pendingMessageFlush = null
		try {
			flushPendingMessageEvents(run)
		} catch {
			// Keep the batch pending. The next chunk or lifecycle boundary retries it.
		}
	}, MESSAGE_FLUSH_DELAY_MS)
}

function cancelPendingMessageFlush(run: ChatRun): void {
	if (!run.pendingMessageFlush) return
	clearTimeout(run.pendingMessageFlush)
	run.pendingMessageFlush = null
}

function pendingTextLength(run: ChatRun): number {
	return run.pendingMessageEvents.reduce(
		(length, event) => length + (event.type === "text" ? event.text.length : 0),
		0,
	)
}

function flushPendingMessageEvents(run: ChatRun): void {
	cancelPendingMessageFlush(run)
	if (run.pendingMessageEvents.length === 0) return
	const pending = run.pendingMessageEvents
	stmts.updateMessageContent.run(serializeContent(assistantMessageContent(run, pending)), run.assistantMessageId)
	commitPendingMessageEvents(run, pending)
}

function commitMessageEvents(run: ChatRun, events: MessageStreamEvent[]): void {
	const now = Date.now()
	for (const event of events) {
		if (event.type === "text") run.assistantContent += event.text
		else if (event.type !== "image" && event.type !== "audio") run.toolParts.push(event)
		run.streamEvents.push(event)
	}
	run.updatedAt = now
	const firstEventIndex = run.streamEvents.length - events.length
	for (let index = 0; index < events.length; index++) {
		broadcastRunEvent(run, events[index], firstEventIndex + index)
	}
}

function commitPendingMessageEvents(run: ChatRun, pending: MessageStreamEvent[]): void {
	if (pending.length === 0) return
	run.pendingMessageEvents = []
	commitMessageEvents(run, pending)
}

function assistantHasContent(run: ChatRun, pending: MessageStreamEvent[]): boolean {
	if (
		run.assistantContent.trim() !== "" ||
		run.toolParts.length > 0 ||
		run.streamEvents.slice(run.messageEventStart).some((event) => event.type === "image" || event.type === "audio")
	)
		return true
	return pending.some((event) => event.type !== "text" || event.text.trim() !== "")
}

function persistAssistantRow(run: ChatRun, pending: MessageStreamEvent[] = []): void {
	stmts.updateMessageContent.run(serializeContent(assistantMessageContent(run, pending)), run.assistantMessageId)
}

export function streamChatRun(run: ChatRun, structured = false, afterEventIndex = -1): Response {
	const encoder = new TextEncoder()
	let listener: ((event: ChatStreamEvent | null, eventIndex?: number) => void) | null = null
	const stream = new ReadableStream({
		start(controller) {
			let closed = false
			const write = (event: ChatStreamEvent | null, eventIndex?: number) => {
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
				const payload = structured
					? encodeChatStreamEvent(event, eventIndex)
					: encodeLegacyChatStreamEvent(event)
				if (!payload) return
				try {
					controller.enqueue(encoder.encode(payload))
				} catch {
					closed = true
				}
			}
			for (let index = Math.max(0, afterEventIndex + 1); index < run.streamEvents.length; index++) {
				write(run.streamEvents[index], index)
			}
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
	if (event.type === "tool_call") return formatToolCallTrace(event.name, event.args)
	if (event.type === "tool_result") return formatToolResultTrace(event.name, event.result)
	if (event.type === "context") {
		return `${CONTEXT_USAGE_SENTINEL}${Buffer.from(JSON.stringify(event.usage)).toString("base64")}\n`
	}
	// Server-owned compaction must be invisible to stale legacy clients. Older
	// clients treat the compact sentinel as an instruction to overwrite Core's
	// transcript after the stream ends, which can erase a post-compaction reply.
	if (event.type === "compaction_committed" || event.type === "context_snapshot_committed") return null
	if (event.type === "compact") return `${COMPACT_SENTINEL}${event.payload}`
	if (event.type === "error") return `${ERROR_SENTINEL}${event.error}`
	// Steer events have no legacy representation; stale clients simply don't see them.
	return null
}

export function createEphemeralChatRun(): ChatRun {
	const run = newChatRun("", 0)
	createChatRunRecord({ id: run.id, title: "Ephemeral chat", refId: null })
	registerChatRun(run)
	return run
}

export function createPersistentChatRun(sessionId: string): ChatRun {
	const now = Date.now()
	const run = newChatRun(sessionId, 0, now)
	db.transaction(() => {
		const result = stmts.insertStreamingMessage.run(sessionId, "assistant", serializeContent(textContent("")), now)
		run.assistantMessageId = result.lastInsertRowid as number
		run.rootAssistantMessageId = run.assistantMessageId
		stmts.bumpSession.run(now, sessionId)
		createChatRunRecord({ id: run.id, title: `Chat ${sessionId}`, refId: sessionId })
	})()
	registerChatRun(run)
	return run
}

function newChatRun(sessionId: string, assistantMessageId: number, now = Date.now()): ChatRun {
	const run: ChatRun = {
		id: crypto.randomUUID(),
		sessionId,
		assistantMessageId,
		rootAssistantMessageId: assistantMessageId,
		abort: new AbortController(),
		streamEvents: [],
		messageEventStart: 0,
		listeners: new Set(),
		status: "running",
		createdAt: now,
		updatedAt: now,
		assistantContent: "",
		pendingMessageEvents: [],
		pendingMessageFlush: null,
		toolParts: [],
		steeringQueue: [],
		acceptingSteers: true,
	}
	return run
}

function registerChatRun(run: ChatRun): void {
	runsById.set(run.id, run)
	if (run.sessionId) activeRunBySession.set(run.sessionId, run)
}
