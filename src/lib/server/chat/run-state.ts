import { setTimeout as sleep } from "node:timers/promises"
import { liveRunRead, liveRunWrite, forgetLiveRunReceipts, liveRunReadAsync } from "./live-engine.ts"
import { domainStreamValues } from "../core/domain-stream.ts"
import { RuntimeShutdownError } from "../core/shutdown"
import { chatStore, FileChatStore } from "./file-store"
import { emitActivity } from "../observability/activity"
import { runWithUserContext } from "../core/users"
import { domainQueryAsync } from "../core/domain-client"
import type { ChatRunPhase, MessageContent, ToolCallPart, ToolResultPart } from "@clara/shared"
import type { ChatContextUsage, ChatStreamEvent } from "$lib/chat-stream"

export type ChatRunStatus = "running" | "done" | "error" | "cancelled" | "interrupted"
type MessageStreamEvent = Extract<
	ChatStreamEvent,
	{ type: "text" | "tool_call" | "tool_result" | "image" | "audio" | "video" }
>
export interface SteeredMessage {
	messageId: number
	createdAt: number
	content: MessageContent
}

interface NativeRun {
	id: string
	userId: string
	sessionId: string
	assistantMessageId: number
	assistantMessageCreatedAt: number
	rootAssistantMessageId: number
	streamEvents: ChatStreamEvent[]
	messageEventStart: number
	status: ChatRunStatus
	phase: ChatRunPhase
	error?: string | null
	createdAt: number
	updatedAt: number
	assistantContent: string
	pendingMessageEvents: MessageStreamEvent[]
	toolParts: (ToolCallPart | ToolResultPart)[]
	steeringQueue: SteeredMessage[]
	acceptingSteers: boolean
	version: number
	aborted?: boolean
	shutdown?: boolean
	directory: string
	changedVersion?: number
	finalizedVersion?: number
}

/** Native run data used by remaining service observers. */
export interface ChatRun extends Omit<NativeRun, "error"> {
	error?: string
	abort: AbortController
	completion?: Promise<void>
	finalization?: Promise<void>
}
interface RunObserver {
	run: ChatRun
	watch: AbortController
	notified: boolean
	settled: Promise<void>
	resolve: () => void
	changed: number
	finalized: number
}
const observers = new Map<string, RunObserver>()
const key = (user: string, id: string) => `${user}:${id}`
export type ChatRunCompletionListener = (run: ChatRun, status: ChatRunStatus, error?: string) => void
// Remaining M5 consumers contain closures. This is their callback endpoint;
// native subscriptions determine when a completed observation is available.
const completionListeners = new Set<ChatRunCompletionListener>()
export function onChatRunComplete(listener: ChatRunCompletionListener) {
	completionListeners.add(listener)
	return () => completionListeners.delete(listener)
}

function apply(state: NativeRun): ChatRun {
	const handle = observers.get(key(state.userId, state.id))
	if (handle && state.version < handle.run.version) return handle.run
	const run: ChatRun = handle?.run ?? { ...state, error: state.error ?? undefined, abort: new AbortController() }
	Object.assign(run, state, { error: state.error ?? undefined })
	if (state.aborted && !run.abort.signal.aborted)
		run.abort.abort(state.shutdown ? new RuntimeShutdownError() : undefined)
	if (handle && state.sessionId && (state.changedVersion ?? 0) > handle.changed) {
		const finalized = (state.finalizedVersion ?? 0) > handle.finalized
		handle.changed = state.changedVersion ?? 0
		handle.finalized = state.finalizedVersion ?? 0
		try {
			new FileChatStore(state.directory, state.userId).notifyNativeSessionChange(
				finalized ? state.sessionId : undefined,
			)
		} catch (error) {
			console.warn("Chat change notification deferred:", error)
		}
	}
	if (handle && state.status !== "running" && !handle.notified) {
		handle.notified = true
		runWithUserContext(state.userId, () => {
			for (const listener of completionListeners) {
				try {
					listener(run, state.status, state.error ?? undefined)
				} catch {
					/* Isolate delivery consumers. */
				}
			}
		})
		handle.resolve()
		handle.watch.abort()
	}
	return run
}

function register(state: NativeRun): ChatRun {
	const id = key(state.userId, state.id)
	if (!observers.has(id)) {
		let resolve!: () => void
		const settled = new Promise<void>((done) => {
			resolve = done
		})
		const run = { ...state, error: state.error ?? undefined, abort: new AbortController() }
		const handle: RunObserver = {
			run,
			watch: new AbortController(),
			notified: false,
			settled,
			resolve,
			changed: 0,
			finalized: 0,
		}
		observers.set(id, handle)
		void observeRun(handle)
	}
	return apply(state)
}

/** Register remaining service observers when they actually request a live run. */
function observed(state: NativeRun): ChatRun {
	return state.status === "running" ? register(state) : apply(state)
}

/** The remaining runner explicitly observes the invocation it starts. */
export function observeNativeChatRun(state: NativeRun): ChatRun {
	return register(state)
}

async function observeRun(handle: RunObserver) {
	const { run, watch } = handle
	while (!watch.signal.aborted) {
		try {
			for await (const state of domainStreamValues<NativeRun>(
				"/_clara/live/run",
				{ user: run.userId, id: run.id },
				watch.signal,
			))
				apply(state)
			if (handle.notified) return
		} catch {
			if (watch.signal.aborted) return
		}
		await sleep(250, undefined, { signal: watch.signal }).catch(() => undefined)
	}
}

async function change<T>(run: ChatRun, command: string, fields: Record<string, unknown> = {}): Promise<T> {
	const reply = await liveRunWrite<T>(command, { id: run.id, ...fields }, run.userId)
	if (reply.state) apply(reply.state as unknown as NativeRun)
	return reply.result
}

export function getChatRun(runId: string | null, sessionId: string | null): ChatRun | null {
	const state = liveRunRead<NativeRun | null>("lookup", { id: runId, sessionId })
	return state ? observed(state) : null
}
export async function getChatRunAsync(
	runId: string | null,
	sessionId: string | null,
	signal?: AbortSignal,
): Promise<ChatRun | null> {
	const state = await liveRunReadAsync<NativeRun | null>("lookup", { id: runId, sessionId }, signal)
	// Remaining voice consumers subscribe at lookup. Native execution no longer
	// waits on Node to register an observer before starting its model request.
	return state ? observed(state) : null
}
export function getActiveOrRecentChatRun(sessionId: string): ChatRun | null {
	const state = liveRunRead<NativeRun | null>("lookup", { sessionId, recent: true })
	return state ? apply(state) : null
}
export function runningChatSessionIds() {
	return liveRunRead<NativeRun[]>("running").map((run) => run.sessionId)
}
export function hasRunningChatRun(sessionId: string) {
	return getChatRun(null, sessionId)?.status === "running"
}
export function getSteerableChatRun(sessionId: string) {
	const run = getChatRun(null, sessionId)
	return run?.status === "running" && run.acceptingSteers ? run : null
}
export async function cleanupRecentChatRuns() {
	const { result } = await liveRunWrite<{ userId: string; id: string }[]>("cleanup")
	for (const retired of result) {
		releaseChatRun(retired.userId, retired.id)
	}
}
/** Release physical handles when the native owner expires its replay. */
export function releaseChatRun(user: string, runId: string) {
	const id = key(user, runId)
	observers.get(id)?.watch.abort()
	observers.delete(id)
	forgetLiveRunReceipts(user, runId)
}
export async function abortChatRun(run: ChatRun) {
	return change<boolean>(run, "abort")
}
export async function stopChatRuns() {
	const reply = await domainQueryAsync({ domain: "chat-execution", command: "shutdown" })
	if (reply.error) throw new Error(reply.error)
	await Promise.all([...observers.values()].map((handle) => handle.settled))
}
export async function enqueueSteer(run: ChatRun, message: SteeredMessage) {
	return change<boolean>(run, "enqueue", { message })
}
export async function steerChatRun<T = { receipt: { message_id: number | null } | null }>(
	sessionId: string,
	content: MessageContent,
	requestId?: string,
	options?: string,
): Promise<T> {
	const active = await getChatRunAsync(null, sessionId)
	const run = active?.status === "running" && active.acceptingSteers ? active : null
	const reply = await liveRunWrite<T>("steer", {
		id: run?.id ?? "",
		sessionId,
		content,
		...(requestId === undefined ? {} : { requestId }),
		...(options === undefined ? {} : { options }),
	})
	if (reply.state) apply(reply.state as unknown as NativeRun)
	return reply.result
}
export async function drainSteeringQueue(run: ChatRun) {
	return change<SteeredMessage[]>(run, "drain")
}
export async function splitAssistantMessage(run: ChatRun) {
	return change<number>(run, "split")
}
export async function beginRunAttempt(run: ChatRun) {
	return change<number>(run, "begin")
}
export async function retryRunAttempt(run: ChatRun, start: number, attempt: number) {
	await change(run, "retry", { start, attempt })
	await emitChatActivity(run, "llm.retry", { attempt })
}
export async function emitRunText(run: ChatRun, text: string) {
	await change(run, "text", { text })
}
export async function emitRunParts(run: ChatRun, parts: MessageStreamEvent[]) {
	return change<boolean>(run, "parts", { parts })
}
export async function emitRunSteer(run: ChatRun, deliveredIds: number[], assistantMessageId: number) {
	await change(run, "event", { event: { type: "steer", deliveredIds, assistantMessageId } })
}
export async function emitRunContextUsage(run: ChatRun, usage: ChatContextUsage) {
	await change(run, "event", { event: { type: "context", usage } })
}
export async function emitRunError(run: ChatRun, error: string) {
	await change(run, "event", { event: { type: "error", error } })
}
export async function emitRunNotice(run: ChatRun, text: string) {
	await change(run, "event", { event: { type: "notice", text } })
}
export async function setRunPhase(run: ChatRun, phase: ChatRunPhase) {
	await change(run, "phase", { phase })
}
export async function stopRunSteering(run: ChatRun) {
	await change(run, "stop-steering")
}
export async function clearRunHistory(run: ChatRun) {
	await change(run, "history-cleared")
}
export function finishRun(run: ChatRun, status: ChatRunStatus, error?: string): Promise<void> {
	return (run.finalization ??= change<void>(run, "finish", { status, error }).then(() => undefined))
}
export function emitChatActivity(run: ChatRun, type: string, event: Record<string, unknown> = {}) {
	return emitActivity({
		type,
		scope: "chat",
		runId: run.id,
		sessionId: run.sessionId || undefined,
		assistantMessageId: run.assistantMessageId || undefined,
		userId: run.userId,
		...event,
	})
}
export async function createPersistentChatRun(
	sessionId: string,
	id: string = crypto.randomUUID(),
	toolFailureIds?: number[],
): Promise<ChatRun> {
	const files = chatStore()
	const reply = await liveRunWrite("create", {
		sessionId,
		id,
		directory: files.directory,
		requireIdleQueue: !!toolFailureIds?.length,
		toolFailureIds,
	})
	const run = register(reply.state as unknown as NativeRun)
	return run
}
export async function createEphemeralChatRun(): Promise<ChatRun> {
	chatStore()
	const reply = await liveRunWrite("create", { sessionId: "", id: crypto.randomUUID() })
	return register(reply.state as unknown as NativeRun)
}
export { streamChatRun } from "./run-stream"
