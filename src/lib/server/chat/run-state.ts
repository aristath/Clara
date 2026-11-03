import { RuntimeShutdownError } from "../core/shutdown"
import { chatStore } from "./file-store"
import { createChatRunRecord, finishChatRunRecord, listChatRunRecords } from "../observability/chat-run-history"
import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import { textContent } from "$lib/types/chat"
import type { ChatRunPhase, MessageContent, MessagePart, ToolCallPart, ToolResultPart } from "@clara/shared"
import { type ChatContextUsage, type ChatStreamEvent } from "$lib/chat-stream"

const RECENT_RUN_TTL_MS = 10 * 60 * 1000
const MESSAGE_FLUSH_DELAY_MS = 50
const MESSAGE_FLUSH_MAX_CHARS = 512

export type ChatRunStatus = "running" | "done" | "error" | "cancelled"
type MessageStreamEvent = Extract<
	ChatStreamEvent,
	{ type: "text" | "tool_call" | "tool_result" | "image" | "audio" | "video" }
>

/** A user message persisted to the session and awaiting delivery to a running turn. */
export interface SteeredMessage {
	messageId: number
	createdAt: number
	content: MessageContent
}

export interface ChatRun {
	userId: string
	id: string
	sessionId: string
	assistantMessageId: number
	/** Creation time of the current canonical assistant row, including after splits. */
	assistantMessageCreatedAt: number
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
	phase: ChatRunPhase
	error?: string
	createdAt: number
	updatedAt: number
	/** Text already committed to the canonical message row. */
	assistantContent: string
	/** Content waiting for the next bounded file flush; never replayed or broadcast early. */
	pendingMessageEvents: MessageStreamEvent[]
	pendingMessageFlush: ReturnType<typeof setTimeout> | null
	// Structured tool activity owned by the current assistant row. The ordered
	// committed streamEvents ledger is the message-row projection source; this list lets row-split
	// cleanup distinguish a tool-only response from an untouched placeholder.
	toolParts: (ToolCallPart | ToolResultPart)[]
	// Steer messages queued while the run is active; the execution loop drains them at
	// the top of each iteration so the next LLM call sees them.
	steeringQueue: SteeredMessage[]
	steeringMessageIds?: Set<number>
	// False once the run has produced its terminal answer and is only doing final
	// async bookkeeping. The stream can still be replayed, but new steers must fall
	// back to a fresh turn instead of being accepted and left unanswered.
	acceptingSteers: boolean
}

let acceptingRuns = true
const runsById = new Map<string, ChatRun>()
const activeRunBySession = new Map<string, ChatRun>()
const sessionRunKey = (sessionId: string, userId = currentUserId()) => `${userId}:${sessionId}`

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
	const run = runId ? runsById.get(runId) : sessionId ? activeRunBySession.get(sessionRunKey(sessionId)) : undefined
	return run?.userId === currentUserId() ? run : null
}

export function getActiveOrRecentChatRun(sessionId: string): ChatRun | null {
	const active = activeRunBySession.get(sessionRunKey(sessionId))
	if (active) return active
	const row = listChatRunRecords(Number.MAX_SAFE_INTEGER).find((run) => run.refId === sessionId)
	return row ? (runsById.get(row.id) ?? null) : null
}

/** Trusted live observations for native admission; durable run records stay in Go. */
export function runningChatSessionIds(): string[] {
	const user = currentUserId()
	return [...runsById.values()]
		.filter((run) => run.userId === user && run.status === "running")
		.map((run) => run.sessionId)
}

export function hasRunningChatRun(sessionId: string): boolean {
	return activeRunBySession.get(sessionRunKey(sessionId))?.status === "running"
}

export function getSteerableChatRun(sessionId: string): ChatRun | null {
	const run = activeRunBySession.get(sessionRunKey(sessionId))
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

/** Abort active inference and wait for its normal persistence/completion path. */
export async function stopChatRuns(): Promise<void> {
	acceptingRuns = false
	const running = [...runsById.values()].filter((run) => run.status === "running")
	await Promise.all(
		running.map(
			(run) =>
				new Promise<void>((resolve) => {
					const unsubscribe = onChatRunComplete((completed) => {
						if (completed !== run) return
						unsubscribe()
						resolve()
					})
					run.acceptingSteers = false
					run.abort.abort(new RuntimeShutdownError())
				}),
		),
	)
}

/** Queue a persisted user message for delivery to a running turn (see drainSteeringQueue). */
export function enqueueSteer(run: ChatRun, message: SteeredMessage): void {
	const accepted = (run.steeringMessageIds ??= new Set<number>())
	if (accepted.has(message.messageId)) return
	accepted.add(message.messageId)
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
	const newId = (() => {
		if (run.assistantMessageId > 0 && !hasContent) {
			chatStore(run.userId).deleteMessage(run.sessionId, run.assistantMessageId)
		} else if (run.assistantMessageId > 0) {
			persistAssistantRow(run, pending)
			chatStore(run.userId).updateMessage(run.sessionId, run.assistantMessageId, (message) => {
				message.state = "final"
				message.finalized_at = now
			})
		}
		const inserted = chatStore(run.userId).appendMessage(run.sessionId, "assistant", textContent(""), {
			state: "streaming",
			now,
		})
		if (!inserted) throw new Error("Conversation no longer exists")
		return inserted.id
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
	run.assistantMessageCreatedAt = Math.floor(now / 1000) * 1000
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

export function emitRunError(run: ChatRun, error: string) {
	try {
		flushPendingMessageEvents(run)
	} catch {
		run.pendingMessageEvents = []
	}
	emitRunEvent(run, { type: "error", error })
}

export function emitRunNotice(run: ChatRun, text: string) {
	emitRunEvent(run, { type: "notice", text })
}

/** A stable event boundary protects earlier successful tool continuations in this message. */
export function beginRunAttempt(run: ChatRun): number {
	if (run.sessionId) flushPendingMessageEvents(run)
	return run.streamEvents.length
}

/** Remove failed prose while keeping already accepted actions and their attachments. */
export function retryRunAttempt(run: ChatRun, start: number, attempt: number): void {
	cancelPendingMessageFlush(run)
	run.pendingMessageEvents = run.pendingMessageEvents.filter((event) => event.type !== "text")
	for (const event of run.streamEvents.slice(start)) {
		// Keep event positions stable for reconnect cursors; scrub discarded text in place.
		if (event.type === "text") event.text = ""
	}
	const content = assistantMessageContent(run, run.pendingMessageEvents)
	const olderRetries = run.streamEvents.slice(start).filter((event) => event.type === "retry")
	if (run.sessionId) {
		const saved = chatStore(run.userId).updateMessage(run.sessionId, run.assistantMessageId, (message) => {
			message.content = content
		})
		if (!saved && !run.abort.signal.aborted) throw new Error("Reply destination no longer exists")
	}
	commitPendingMessageEvents(run, run.pendingMessageEvents)
	run.assistantContent = content.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
	emitRunEvent(run, { type: "retry", attempt, content })
	// Only a saved, published replacement can supersede the prior recovery checkpoint.
	for (const event of olderRetries) event.content = textContent("")
	emitChatActivity(run, "llm.retry", { attempt })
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
	let publishPending = hasContent
	const finishedAt = Date.now()
	if (run.steeringQueue.length > 0) {
		// Steers queued after the run's final decision were not delivered to this turn;
		// they are persisted and shape the next one. Record that for observability.
		emitChatActivity(run, "chat.steer.deferred", { count: run.steeringQueue.length })
	}
	const finishPersistedRun = () => {
		if (run.assistantMessageId > 0) {
			if (hasContent) {
				publishPending = persistAssistantRow(run, pending)
				chatStore(run.userId).updateMessage(run.sessionId, run.assistantMessageId, (message) => {
					message.state = "final"
					message.finalized_at = finishedAt
				})
			} else {
				chatStore(run.userId).deleteMessage(run.sessionId, run.assistantMessageId)
			}
		}
		finishChatRunRecord(run.id, status, run.sessionId, errorMessage ?? null, run.userId)
	}
	try {
		finishPersistedRun()
	} catch (cause) {
		status = "error"
		errorMessage = `Could not save the reply: ${cause instanceof Error ? cause.message : String(cause)}`
		publishPending = false
		try {
			finishChatRunRecord(run.id, status, run.sessionId, errorMessage, run.userId)
		} catch (error) {
			console.error("Could not record chat persistence failure:", error)
		}
		const event: ChatStreamEvent = { type: "error", error: errorMessage }
		run.streamEvents.push(event)
		broadcastRunEvent(run, event, run.streamEvents.length - 1)
	}
	if (publishPending) commitPendingMessageEvents(run, pending)
	else run.pendingMessageEvents = []
	run.acceptingSteers = false
	run.status = status
	run.error = errorMessage
	run.updatedAt = finishedAt
	activeRunBySession.delete(sessionRunKey(run.sessionId, run.userId))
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
		if (event.type === "retry") {
			parts.splice(0, parts.length, ...structuredClone(event.content.parts))
		} else if (event.type === "text") {
			const previous = parts.at(-1)
			if (previous?.type === "text") previous.text += event.text
			else if (event.text) parts.push({ type: "text", text: event.text })
		} else if (
			event.type === "tool_call" ||
			event.type === "tool_result" ||
			event.type === "image" ||
			event.type === "audio" ||
			event.type === "video"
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
	const saved = chatStore(run.userId).updateMessage(run.sessionId, run.assistantMessageId, (message) => {
		message.content = assistantMessageContent(run, pending)
	})
	if (!saved) {
		if (run.abort.signal.aborted) {
			run.pendingMessageEvents = []
			return
		}
		throw new Error("Reply destination no longer exists")
	}
	commitPendingMessageEvents(run, pending)
}

function commitMessageEvents(run: ChatRun, events: MessageStreamEvent[]): void {
	const now = Date.now()
	for (const event of events) {
		if (event.type === "text") run.assistantContent += event.text
		else if (event.type !== "image" && event.type !== "audio" && event.type !== "video") run.toolParts.push(event)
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
		run.streamEvents
			.slice(run.messageEventStart)
			.some((event) => event.type === "image" || event.type === "audio" || event.type === "video")
	)
		return true
	return pending.some((event) => event.type !== "text" || event.text.trim() !== "")
}

function persistAssistantRow(run: ChatRun, pending: MessageStreamEvent[] = []): boolean {
	const saved = chatStore(run.userId).updateMessage(run.sessionId, run.assistantMessageId, (message) => {
		message.content = assistantMessageContent(run, pending)
	})
	if (!saved && !run.abort.signal.aborted) throw new Error("Reply destination no longer exists")
	return Boolean(saved)
}

/** Subscribe to committed events directly, independent of any transport encoding. */
export function subscribeChatRun(
	run: ChatRun,
	listener: (event: ChatStreamEvent | null, eventIndex?: number) => void,
	afterEventIndex = -1,
): () => void {
	let active = true
	const unsubscribe = () => {
		active = false
		run.listeners.delete(deliver)
	}
	const deliver = (event: ChatStreamEvent | null, eventIndex?: number) => {
		if (!active) return
		if (!event) unsubscribe()
		try {
			listener(event, eventIndex)
		} catch (error) {
			unsubscribe()
			throw error
		}
	}
	// Replay and attachment happen synchronously: no committed events can fall into a gap.
	for (let index = Math.max(0, afterEventIndex + 1); index < run.streamEvents.length; index++) {
		deliver(run.streamEvents[index], index)
	}
	if (run.status !== "running") deliver(null)
	else if (active) run.listeners.add(deliver)
	return unsubscribe
}

export function createEphemeralChatRun(): ChatRun {
	chatStore() // Recover file history before admitting any new run.
	const run = newChatRun("", 0)
	createChatRunRecord({ id: run.id, title: "Ephemeral chat", refId: null })
	registerChatRun(run)
	return run
}

export function createPersistentChatRun(sessionId: string, runId?: string): ChatRun {
	chatStore() // Recover file history before appending this run's placeholder.
	const now = Date.now(),
		run = newChatRun(sessionId, 0, now, runId)
	const message = chatStore().appendMessage(sessionId, "assistant", textContent(""), {
		state: "streaming",
		now,
		...(runId ? { requestId: `run:${runId}` } : {}),
	})
	if (!message) throw new Error("Conversation no longer exists")
	run.assistantMessageId = message.id
	run.assistantMessageCreatedAt = message.created_at
	run.rootAssistantMessageId = message.id
	createChatRunRecord({ id: run.id, title: `Chat ${sessionId}`, refId: sessionId })
	registerChatRun(run)
	return run
}

function newChatRun(sessionId: string, assistantMessageId: number, now = Date.now(), runId?: string): ChatRun {
	if (!acceptingRuns) throw new Error("Clara is shutting down")
	const run: ChatRun = {
		userId: currentUserId(),
		id: runId ?? crypto.randomUUID(),
		sessionId,
		assistantMessageId,
		assistantMessageCreatedAt: now,
		rootAssistantMessageId: assistantMessageId,
		abort: new AbortController(),
		streamEvents: [],
		messageEventStart: 0,
		listeners: new Set(),
		status: "running",
		phase: "preparing",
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
	if (run.sessionId) activeRunBySession.set(sessionRunKey(run.sessionId, run.userId), run)
}

export { streamChatRun } from "./run-stream"
