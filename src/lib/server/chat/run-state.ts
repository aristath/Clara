import { runsById, activeRunBySession, runRegistryKey } from "./run-registry.ts"
import { transitionRun, projectRunEvents, type RunTransition } from "./run-engine.ts"
import { persistConversationState } from "./state-engine.ts"
import { GoTransportError } from "../core/go-engine.ts"
import { RuntimeShutdownError } from "../core/shutdown"
import { chatStore } from "./file-store"
import { createChatRunRecord, finishChatRunRecord, listChatRunRecords } from "../observability/chat-run-history"
import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import { textContent } from "$lib/types/chat"
import type { ChatRunPhase, MessageContent, ToolCallPart, ToolResultPart } from "@clara/shared"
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
	/** A committed user clear removed this run's destination; settle it as cancelled. */
	historyCleared?: boolean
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
	durableContentHash?: string
	finalization?: Promise<void>
	completion?: Promise<void>
	/** Content waiting for the next bounded file flush; never replayed or broadcast early. */
	pendingMessageEvents: MessageStreamEvent[]
	pendingMessageFlush: ReturnType<typeof setTimeout> | null
	// Live tool activity supports steering decisions and private-thought observations.
	// The native owner projects durable content from the ordered stream events.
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
	const run = runId
		? runsById.get(runRegistryKey(runId, currentUserId()))
		: sessionId
			? activeRunBySession.get(sessionRunKey(sessionId))
			: undefined
	return run?.userId === currentUserId() ? run : null
}

export function getActiveOrRecentChatRun(sessionId: string): ChatRun | null {
	const active = activeRunBySession.get(sessionRunKey(sessionId))
	if (active) return active
	const row = listChatRunRecords(Number.MAX_SAFE_INTEGER).find((run) => run.refId === sessionId)
	return row ? (runsById.get(runRegistryKey(row.id, currentUserId())) ?? null) : null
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
	if (run.abort.signal.aborted) return true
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
	if (run.status !== "running" || run.finalization) throw new Error("Chat run is already finishing")
	cancelPendingMessageFlush(run)
	const pending = run.pendingMessageEvents
	const now = Date.now()
	const reply = transitionRun(run, "split", {
		now,
		events: [...run.streamEvents.slice(run.messageEventStart), ...pending],
	})
	if (reply.published) commitPendingMessageEvents(run, pending)
	else run.pendingMessageEvents = []
	if (reply.published) chatStore(run.userId).notifyNativeSessionChange(run.sessionId)

	return reanchorAssistantMessage(run, reply.messageId, now)
}

/** Point an active run at an assistant row created transactionally elsewhere. */
function reanchorAssistantMessage(run: ChatRun, newId: number, now = Date.now()): number {
	if (run.pendingMessageEvents.length > 0) throw new Error("Cannot reanchor a run with pending assistant content")
	cancelPendingMessageFlush(run)
	run.assistantMessageId = newId
	run.assistantMessageCreatedAt = Math.floor(now / 1000) * 1000
	run.assistantContent = ""
	run.durableContentHash = undefined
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
	if (text === "" || run.status !== "running" || run.finalization) return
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
export function emitRunParts(run: ChatRun, parts: MessageStreamEvent[]): boolean {
	if (run.status !== "running" || run.finalization) return false
	if (!run.sessionId) {
		commitMessageEvents(run, parts)
		return true
	}
	run.pendingMessageEvents.push(...parts)
	flushPendingMessageEvents(run)
	return true
}

export function emitRunContextUsage(run: ChatRun, usage: ChatContextUsage) {
	emitRunEvent(run, { type: "context", usage })
}

export function emitRunError(run: ChatRun, error: string) {
	try {
		flushPendingMessageEvents(run)
	} catch {
		// A diagnostic is not an acknowledgement of the pending reply content.
		const event: ChatStreamEvent = { type: "error", error }
		run.streamEvents.push(event)
		broadcastRunEvent(run, event, run.streamEvents.length - 1)
		return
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
	if (run.status !== "running" || run.finalization) return
	cancelPendingMessageFlush(run)
	run.pendingMessageEvents = run.pendingMessageEvents.filter((event) => event.type !== "text")
	for (const event of run.streamEvents.slice(start)) {
		// Keep event positions stable for reconnect cursors; scrub discarded text in place.
		if (event.type === "text") event.text = ""
	}
	const events = [...run.streamEvents.slice(run.messageEventStart), ...run.pendingMessageEvents]
	const olderRetries = run.streamEvents.slice(start).filter((event) => event.type === "retry")
	const content = run.sessionId ? transitionRun(run, "retry", { events }).content! : projectRunEvents(events)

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

export function finishRun(run: ChatRun, status: ChatRunStatus, errorMessage?: string): Promise<void> {
	if (run.finalization) return run.finalization
	if (run.status !== "running") return Promise.resolve()
	let resolve!: () => void
	run.finalization = new Promise<void>((done) => {
		resolve = done
	})
	run.acceptingSteers = false
	cancelPendingMessageFlush(run)
	const pending = run.pendingMessageEvents
	const finishedAt = Date.now()
	if (run.steeringQueue.length) emitChatActivity(run, "chat.steer.deferred", { count: run.steeringQueue.length })
	const close = (
		savedStatus: ChatRunStatus,
		savedError: string | undefined,
		publish: boolean,
		retainPending = false,
	) => {
		if (publish) commitPendingMessageEvents(run, pending)
		else if (!retainPending) run.pendingMessageEvents = []
		run.status = savedStatus
		run.error = savedError
		run.updatedAt = finishedAt
		if (activeRunBySession.get(sessionRunKey(run.sessionId, run.userId)) === run)
			activeRunBySession.delete(sessionRunKey(run.sessionId, run.userId))
		for (const listener of run.listeners) {
			try {
				listener(null)
			} catch {
				/* isolate listeners */
			}
		}
		run.listeners.clear()
		for (const listener of completionListeners) {
			try {
				listener(run, savedStatus, savedError)
			} catch {
				/* isolate listeners */
			}
		}
		resolve()
	}
	const save = () => {
		let reply: RunTransition | undefined
		if (run.sessionId)
			reply = transitionRun(run, "finish", {
				events: [...run.streamEvents.slice(run.messageEventStart), ...pending],
				status: run.historyCleared ? "cancelled" : status,
				error: run.historyCleared ? null : (errorMessage ?? null),
				now: finishedAt,
			})
		else finishChatRunRecord(run.id, status, errorMessage ?? null, run.userId)
		if (reply?.published) chatStore(run.userId).notifyNativeSessionChange(run.sessionId)
		close(reply?.status ?? status, reply ? (reply.error ?? undefined) : errorMessage, reply?.published ?? true)
	}
	const failed = (cause: unknown) => {
		const message = `Could not save the reply: ${cause instanceof Error ? cause.message : String(cause)}`
		let reply: RunTransition | undefined
		try {
			if (run.sessionId) reply = transitionRun(run, "fail", { error: message, now: finishedAt })
		} catch (error) {
			console.error("Could not record chat persistence failure:", error)
		}
		const event: ChatStreamEvent = { type: "error", error: message }
		run.streamEvents.push(event)
		broadcastRunEvent(run, event, run.streamEvents.length - 1)
		close(reply?.status ?? "error", reply ? (reply.error ?? undefined) : message, false, true)
	}
	try {
		save()
	} catch (error) {
		if (
			(error instanceof GoTransportError && error.recoverable) ||
			(error instanceof Error && (error as Error & { storage?: boolean }).storage)
		) {
			void persistConversationState(save).catch(failed)
		} else failed(error)
	}
	return run.finalization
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
	transitionRun(run, "flush", { events: [...run.streamEvents.slice(run.messageEventStart), ...pending] })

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
	createChatRunRecord({ id: run.id, title: "Ephemeral chat" })
	registerChatRun(run)
	return run
}

export function createPersistentChatRun(sessionId: string, runId?: string): ChatRun {
	const existing = runId ? getChatRun(runId, null) : null
	if (existing) {
		if (existing.sessionId !== sessionId) throw new Error("Chat run belongs to another conversation")
		return existing
	}
	chatStore() // Recover file history before appending this run's placeholder.
	const now = Date.now(),
		run = newChatRun(sessionId, 0, now, runId)
	const reply = transitionRun(run, "create", { now })
	run.assistantMessageId = reply.messageId
	run.assistantMessageCreatedAt = reply.createdAt
	run.rootAssistantMessageId = reply.messageId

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
	runsById.set(runRegistryKey(run.id, run.userId), run)
	if (run.sessionId) activeRunBySession.set(sessionRunKey(run.sessionId, run.userId), run)
}

export { streamChatRun } from "./run-stream"
