import { db, stmts } from "../core/user-db"
import { appendChatRunEvent, createChatRunRecord, finishChatRunRecord } from "../observability/chat-run-history"
import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import { serializeContent, textContent } from "$lib/types/chat"

const RECENT_RUN_TTL_MS = 10 * 60 * 1000
export const RESET_SENTINEL = "__RESET__:"

export type ChatRunStatus = "running" | "done" | "error" | "cancelled"

export interface ChatRun {
	id: string
	sessionId: string
	assistantMessageId: number
	abort: AbortController
	chunks: string[]
	listeners: Set<(chunk: string) => void>
	status: ChatRunStatus
	error?: string
	createdAt: number
	updatedAt: number
	persistedAt: number
	persistedLength: number
	assistantContent: string
}

const runsById = new Map<string, ChatRun>()
const activeRunBySession = new Map<string, ChatRun>()

export function cleanupRecentChatRuns() {
	const cutoff = Date.now() - RECENT_RUN_TTL_MS
	for (const [id, run] of runsById) {
		if (run.status !== "running" && run.updatedAt < cutoff) runsById.delete(id)
	}
}

export function getChatRun(runId: string | null, sessionId: string | null): ChatRun | null {
	return runId
		? runsById.get(runId) ?? null
		: sessionId
			? activeRunBySession.get(sessionId) ?? null
			: null
}

export function hasRunningChatRun(sessionId: string): boolean {
	return activeRunBySession.get(sessionId)?.status === "running"
}

export function abortChatRun(run: ChatRun): boolean {
	if (run.status !== "running") return false
	run.abort.abort()
	return true
}

export function emitRun(run: ChatRun, chunk: string) {
	run.chunks.push(chunk)
	run.updatedAt = Date.now()
	appendChatRunEvent(run.id, "chunk", { text: chunk })
	for (const listener of run.listeners) {
		try { listener(chunk) } catch { run.listeners.delete(listener) }
	}
}

export function resetRun(run: ChatRun, content: string) {
	run.chunks = content ? [content] : []
	run.assistantContent = content
	run.updatedAt = Date.now()
	appendChatRunEvent(run.id, "reset", { text: content })
	const marker = `\n${RESET_SENTINEL}${Buffer.from(JSON.stringify({ text: content }), "utf-8").toString("base64")}\n`
	for (const listener of run.listeners) {
		try { listener(marker) } catch { run.listeners.delete(listener) }
	}
}

export function finishRun(run: ChatRun, status: ChatRunStatus, errorMessage?: string) {
	run.status = status
	run.error = errorMessage
	run.updatedAt = Date.now()
	finishChatRunRecord(run.id, status, run.assistantContent.slice(0, 500) || null, errorMessage ?? null)
	activeRunBySession.delete(run.sessionId)
	for (const listener of run.listeners) {
		try { listener("") } catch {}
	}
	run.listeners.clear()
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

export function persistAssistant(run: ChatRun, content: string) {
	run.assistantContent = content
	run.persistedLength = content.length
	const now = Date.now()
	run.persistedAt = now
	db.transaction(() => {
		stmts.updateMessageContent.run(serializeContent(textContent(content)), run.assistantMessageId)
		stmts.bumpSession.run(now, run.sessionId)
	})()
}

export function streamChatRun(run: ChatRun): Response {
	const encoder = new TextEncoder()
	let listener: ((chunk: string) => void) | null = null
	const stream = new ReadableStream({
		start(controller) {
			let closed = false
			const write = (chunk: string) => {
				if (closed) return
				if (!chunk && run.status !== "running") {
					closed = true
					try { controller.close() } catch {}
					return
				}
				if (!chunk) return
				try { controller.enqueue(encoder.encode(chunk)) } catch { closed = true }
			}
			for (const chunk of run.chunks) write(chunk)
			if (run.status !== "running") {
				write("")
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
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
			"X-Chat-Run-Id": run.id,
			"X-Assistant-Message-Id": String(run.assistantMessageId),
		},
	})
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
		abort: new AbortController(),
		chunks: [],
		listeners: new Set(),
		status: "running",
		createdAt: now,
		updatedAt: now,
		persistedAt: now,
		persistedLength: 0,
		assistantContent: "",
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
