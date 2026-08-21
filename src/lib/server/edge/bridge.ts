/**
 * Pipe bridge (M3) — dispatches pipe `write` ops into the core, in-process.
 *
 * The pipe edge and the core share a process, so the bridge calls the same
 * functions the HTTP routes do (inside `runWithUserContext(device.user)`,
 * which is the user-scoping guarantee; the pipe handshake already proved the
 * user's PIN). This keeps one code path for all clients — web, future web
 * rebuild, phone — and no loopback HTTP hop.
 *
 * Exactly-once (SPEC §7): `idemKey` is checked against the user DB's
 * write_keys table BEFORE dispatch; duplicates replay the stored ack.
 */

import type { PipeWriteOp } from "@clara/pipe"
import { runWithUserContext } from "$lib/server/core/users"
import { checkWriteKey, recordWriteAck } from "$lib/server/sync/write-keys"
import { getSessionsHandle } from "$lib/server/core/user-db"
import { getChatSession, deleteChatSession } from "$lib/server/chat/sessions"
import {
	cleanupRecentChatRuns,
	createPersistentChatRun,
	executeChatRun,
	getChatRun,
	hasRunningChatRun,
} from "$lib/server/chat/runner"
import { getTodoHandle } from "$lib/server/todos/store"
import { getEventHandle } from "$lib/server/events/store"
import { displayText, normalizeContent } from "$lib/types/chat"
import { enqueueSteer } from "$lib/server/chat/run-state"

export interface WriteResult {
	ok: boolean
	ref?: Record<string, unknown>
	error?: string
	/** True when the app should retry the same idemKey after a backoff. */
	retryable?: boolean
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) ? value : null
}

function jsonObj(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

/** Validate the write idemKey contract: app-generated unique key (16-64 alphanumerics/dashes). */
function validIdemKey(value: unknown): value is string {
	return typeof value === "string" && /^[0-9a-zA-Z-]{16,64}$/.test(value)
}

/**
 * Check idempotency, dispatch, record. Returns the ack fields.
 * `userId` is the paired user (verified by PIN at pairing).
 */
export function dispatchPipeWrite(
	userId: string,
	op: PipeWriteOp,
	payload: Record<string, unknown>,
	idemKey: string,
): WriteResult {
	if (!validIdemKey(idemKey)) {
		return { ok: false, error: "invalid_idem_key" }
	}
	return runWithUserContext(userId, () => {
		const hit = checkWriteKey(idemKey)
		if (hit.seen) {
			const replayed = hit.ack as WriteResult | null
			if (replayed && typeof replayed === "object") return replayed
			return { ok: false, error: "idempotency_replay_corrupt", retryable: true }
		}
		const result = dispatchOp(op, payload)
		recordWriteAck(idemKey, result)
		return result
	})
}

function dispatchOp(op: PipeWriteOp, payload: Record<string, unknown>): WriteResult {
	try {
		return runOp(op, payload)
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		return {
			ok: false,
			error:
				message
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "_")
					.slice(0, 60) || "error",
		}
	}
}

function runOp(op: PipeWriteOp, payload: Record<string, unknown>): WriteResult {
	switch (op) {
		case "chat.send":
			return chatSend(payload)
		case "chat.steer":
			return chatSteer(payload)
		case "message.react":
			return messageReact(payload)
		case "session.rename":
			return sessionRename(payload)
		case "session.archive":
			return sessionArchive(payload)
		case "session.delete":
			return sessionDelete(payload)
		case "todo.create":
			return todoCreate(payload)
		case "todo.update":
			return todoUpdate(payload)
		case "todo.delete":
			return todoDelete(payload)
		case "event.create":
			return eventCreate(payload)
		case "event.update":
			return eventUpdate(payload)
		case "event.delete":
			return eventDelete(payload)
		default:
			return { ok: false, error: "unknown_op" }
	}
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

function chatSend(payload: Record<string, unknown>): WriteResult {
	const content = str(payload.content)
	if (!content) return { ok: false, error: "content_required" }

	cleanupRecentChatRuns()
	let sessionId = str(payload.sessionId)

	if (sessionId && !getChatSession(sessionId)) {
		return { ok: false, error: "session_not_found" }
	}
	if (sessionId && hasRunningChatRun(sessionId)) {
		return { ok: false, error: "run_in_progress" }
	}

	const userDb = getSessionsHandle()
	if (!sessionId) {
		// No session: create a persistent one so the run is streamable and
		// synced (the app learns the id from this ack + the next sync).
		const id = `app-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
		const now = Date.now()
		userDb.stmts.insertSession.run(id, "App chat", now, now, null)
		sessionId = id
	}

	const run = createPersistentChatRun(sessionId)
	void executeChatRun(run, {
		messages: [{ role: "user", content }],
		sessionId,
	})
	return { ok: true, ref: { sessionId, runId: run.id } }
}

function chatSteer(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	if (!sessionId) return { ok: false, error: "session_id_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }

	const run = getChatRun(null, sessionId)
	if (!run) return { ok: false, error: "no_active_run" }

	const content = str(payload.content)
	if (!content) return { ok: false, error: "content_required" }
	const normalized = normalizeContent(content)
	if (displayText(normalized).trim().length === 0) return { ok: false, error: "content_empty" }

	const userDb = getSessionsHandle()
	const now = Date.now()
	const inserted = userDb.stmts.insertMessage.run(sessionId, "user", content, now)
	userDb.stmts.bumpSession.run(now, sessionId)
	const messageId = inserted.lastInsertRowid as number
	enqueueSteer(run, { messageId, content: normalized })
	return { ok: true, ref: { messageId } }
}

// ---------------------------------------------------------------------------
// Reactions / sessions
// ---------------------------------------------------------------------------

function messageReact(payload: Record<string, unknown>): WriteResult {
	const messageId = num(payload.messageId)
	const type = str(payload.type)
	if (messageId === null || !type) return { ok: false, error: "message_id_and_type_required" }
	const userDb = getSessionsHandle()
	userDb.stmts.upsertReaction.run(messageId, type, Date.now())
	return { ok: true, ref: { messageId } }
}

function sessionRename(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	const name = str(payload.name)
	if (!sessionId || !name) return { ok: false, error: "session_id_and_name_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	getSessionsHandle().stmts.updateSessionName.run(name, Date.now(), sessionId)
	return { ok: true, ref: { sessionId } }
}

function sessionArchive(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	if (!sessionId) return { ok: false, error: "session_id_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	const archived = payload.archived !== false
	getSessionsHandle().stmts.updateSessionArchive.run(archived ? Date.now() : null, Date.now(), sessionId)
	return { ok: true, ref: { sessionId, archived } }
}

function sessionDelete(payload: Record<string, unknown>): WriteResult {
	const sessionId = str(payload.sessionId)
	if (!sessionId) return { ok: false, error: "session_id_required" }
	if (!getChatSession(sessionId)) return { ok: false, error: "session_not_found" }
	deleteChatSession(sessionId)
	return { ok: true, ref: { sessionId } }
}

// ---------------------------------------------------------------------------
// Todos
// ---------------------------------------------------------------------------

function todoCreate(payload: Record<string, unknown>): WriteResult {
	const title = str(payload.title)
	if (!title) return { ok: false, error: "title_required" }
	const priority =
		payload.priority === "low" || payload.priority === "high" || payload.priority === "urgent"
			? payload.priority
			: "normal"
	const item = getTodoHandle().createItem({
		title,
		description: typeof payload.description === "string" ? payload.description : "",
		priority,
		tags: Array.isArray(payload.tags) ? payload.tags.filter((t) => typeof t === "string") : undefined,
		dueAt: jsonObj(payload.dueAt),
	})
	return { ok: true, ref: { id: item.id } }
}

function todoUpdate(payload: Record<string, unknown>): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	const patch: Record<string, unknown> = {}
	if (payload.title !== undefined) patch.title = payload.title
	if (payload.description !== undefined) patch.description = payload.description
	if (payload.done !== undefined) patch.done = payload.done === true
	if (payload.priority !== undefined) patch.priority = payload.priority
	if (payload.tags !== undefined) patch.tags = payload.tags
	if (payload.dueAt !== undefined) patch.dueAt = payload.dueAt
	if (Object.keys(patch).length === 0) return { ok: false, error: "no_fields_to_update" }
	// SAFETY: patch fields are validated against TodoItemPatch at the store boundary.
	const item = getTodoHandle().updateItem(id, patch)
	if (!item) return { ok: false, error: "todo_not_found" }
	return { ok: true, ref: { id: item.id } }
}

function todoDelete(payload: Record<string, unknown>): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	if (!getTodoHandle().deleteItem(id)) return { ok: false, error: "todo_not_found" }
	return { ok: true, ref: { id } }
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

function eventCreate(payload: Record<string, unknown>): WriteResult {
	const title = str(payload.title)
	const at = payload.at
	if (!title || typeof at !== "object" || at === null) return { ok: false, error: "title_and_at_required" }
	const item = getEventHandle().createItem({
		title,
		description: typeof payload.description === "string" ? payload.description : "",
		at: at as never,
		duration: typeof payload.duration === "string" ? payload.duration : "PT0S",
		recurrence: payload.recurrence as never,
	})
	return { ok: true, ref: { id: item.id } }
}

function eventUpdate(payload: Record<string, unknown>): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	const patch: Record<string, unknown> = {}
	if (payload.title !== undefined) patch.title = payload.title
	if (payload.description !== undefined) patch.description = payload.description
	if (payload.at !== undefined) patch.at = payload.at
	if (payload.duration !== undefined) patch.duration = payload.duration
	if (payload.recurrence !== undefined) patch.recurrence = payload.recurrence
	if (Object.keys(patch).length === 0) return { ok: false, error: "no_fields_to_update" }
	// SAFETY: patch fields are validated against EventItemPatch at the store boundary.
	const item = getEventHandle().updateItem(id, patch)
	if (!item) return { ok: false, error: "event_not_found" }
	return { ok: true, ref: { id: item.id } }
}

function eventDelete(payload: Record<string, unknown>): WriteResult {
	const id = num(payload.id)
	if (id === null) return { ok: false, error: "id_required" }
	if (!getEventHandle().deleteItem(id)) return { ok: false, error: "event_not_found" }
	return { ok: true, ref: { id } }
}
