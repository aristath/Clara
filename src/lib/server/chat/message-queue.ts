import { getSessionsHandle } from "../core/user-db"
import { currentUserId, loadProfiles, runWithUserContext } from "../core/users"
import { normalizeContent, serializeContent, type MessageContent } from "$lib/types/chat"
import { appendChatMessage, chatSessionIsLocked, createChatSession, getChatSession } from "./sessions"
import { enqueueSteer, getChatRun, getSteerableChatRun, hasRunningChatRun, startPersistentChatRun } from "./runner"
import type { ChatRunPhase } from "@clara/shared"
import type { ChatRun } from "./run-state"
import { ToolJobStore, terminalJobStatuses, type JobOwner } from "../tools/jobs/store"
import { GoalStore, goalIsOpen, type GoalResume } from "./goals"
import { sessionIsLocked } from "./privacy"

export interface QueuedChatMessage {
	id: number
	requestId: string
	sessionId: string
	content: MessageContent
	status: "queued" | "running" | "done" | "failed"
	messageId: number | null
	runId: string | null
	phase: ChatRunPhase | null
	error: string | null
	createdAt: number
}
export interface QueueChatInput {
	requestId: string
	sessionId?: string | null
	content: MessageContent
	temperature?: number
	agentId?: string | null
	skillId?: string
}
export class QueueConflictError extends Error {}

interface QueueRow {
	id: number
	request_id: string
	session_id: string
	content: string
	options: string
	status: QueuedChatMessage["status"]
	message_id: number | null
	run_id: string | null
	error: string | null
	created_at: number
}
const workers = new Set<string>()
const users = new Set<string>()
let timer: ReturnType<typeof setInterval> | null = null
let stopping = false

function view(row: QueueRow): QueuedChatMessage {
	const run = row.status === "running" && row.run_id ? getChatRun(row.run_id, null) : null
	return {
		id: row.id,
		requestId: row.request_id,
		sessionId: row.session_id,
		content: normalizeContent(JSON.parse(row.content)),
		status: row.status,
		messageId: row.message_id,
		runId: row.run_id,
		phase: run?.sessionId === row.session_id && run.status === "running" ? run.phase : null,
		error: row.error,
		createdAt: row.created_at,
	}
}

export function queueChatMessage(input: QueueChatInput): QueuedChatMessage {
	const db = getSessionsHandle().db
	const row = db.transaction(() => {
		const existing = db.prepare("SELECT * FROM chat_message_queue WHERE request_id = ?").get(input.requestId) as
			| QueueRow
			| undefined
		if (existing) {
			if (
				(input.sessionId != null && existing.session_id !== input.sessionId) ||
				existing.content !== serializeContent(input.content)
			)
				throw new QueueConflictError("requestId was already used for a different message")
			return existing
		}
		const sessionId = input.sessionId ?? createChatSession(undefined).id
		db.prepare(
			"INSERT INTO chat_message_queue (request_id, session_id, content, options, created_at) VALUES (?, ?, ?, ?, ?)",
		).run(
			input.requestId,
			sessionId,
			serializeContent(input.content),
			JSON.stringify({ temperature: input.temperature, agentId: input.agentId, skillId: input.skillId }),
			Date.now(),
		)
		return db.prepare("SELECT * FROM chat_message_queue WHERE request_id = ?").get(input.requestId) as QueueRow
	})()
	users.add(currentUserId())
	return view(row)
}

export function listQueuedChatMessages(sessionId: string): QueuedChatMessage[] {
	const rows = getSessionsHandle()
		.db.prepare(
			"SELECT * FROM chat_message_queue WHERE session_id = ? AND status != 'done' AND json_extract(options,'$.goalResume') IS NULL ORDER BY id",
		)
		.all(sessionId) as QueueRow[]
	return rows.map(view)
}

/** Run state also covers goal continuations, whose internal queue entries are hidden. */
export function getChatQueueState(sessionId: string) {
	const run = getChatRun(null, sessionId)
	const active = run?.status === "running" ? run : null
	const pending = new Set(active?.steeringQueue.map((row) => row.messageId) ?? [])
	if (active) {
		const receipts = getSessionsHandle()
			.db.prepare(
				"SELECT message_id FROM chat_message_queue WHERE session_id=? AND run_id=? AND status='done' AND message_id IS NOT NULL",
			)
			.all(sessionId, active.id) as { message_id: number }[]
		for (const row of receipts) pending.add(row.message_id)
		for (const event of active.streamEvents)
			if (event.type === "steer") for (const id of event.deliveredIds) pending.delete(id)
	}
	return {
		messages: listQueuedChatMessages(sessionId),
		run: active ? { id: active.id, assistantMessageId: active.assistantMessageId, phase: active.phase } : null,
		pendingSteerIds: [...pending],
	}
}

/** Reuse the durable send receipt for retry-safe delivery into an active run. */
export function trySteerChatMessage(input: QueueChatInput & { sessionId: string }): number | null {
	const db = getSessionsHandle().db
	const delivery = db.transaction(() => {
		const existing = db.prepare("SELECT * FROM chat_message_queue WHERE request_id = ?").get(input.requestId) as
			| QueueRow
			| undefined
		if (existing) {
			if (existing.session_id !== input.sessionId || existing.content !== serializeContent(input.content))
				throw new QueueConflictError("requestId was already used for a different message")
			if (existing.message_id !== null) return { messageId: existing.message_id }
		}
		const run = getSteerableChatRun(input.sessionId)
		if (!run) return null
		const receipt = queueChatMessage(input)
		const message = appendChatMessage(input.sessionId, "user", input.content)
		if (!message) throw new Error("Conversation is unavailable")
		new GoalStore(db).activateForUserReply(input.sessionId, message.id)
		db.prepare("UPDATE chat_message_queue SET status='done', message_id=?, run_id=? WHERE id=?").run(
			message.id,
			run.id,
			receipt.id,
		)
		return { messageId: message.id, run }
	})()
	if (delivery?.run) enqueueSteer(delivery.run, { messageId: delivery.messageId, content: input.content })
	return delivery?.messageId ?? null
}

export function retryQueuedChatMessage(id: number, sessionId: string): boolean {
	const db = getSessionsHandle().db
	return db.transaction(() => {
		const row = db
			.prepare("SELECT * FROM chat_message_queue WHERE id=? AND session_id=? AND status='failed'")
			.get(id, sessionId) as QueueRow | undefined
		if (!row) return false
		const options = JSON.parse(row.options) as { resumeJobIds?: string[] }
		const accepted = row.run_id ? new ToolJobStore(db).recoveryJobs(row.run_id, sessionId) : []
		const ids = [...new Set([...(options.resumeJobIds ?? []), ...accepted.map((job) => job.id)])]
		if (ids.length) options.resumeJobIds = ids
		return (
			db
				.prepare(
					"UPDATE chat_message_queue SET status='queued', error=NULL, run_id=NULL, options=? WHERE id=? AND status='failed'",
				)
				.run(JSON.stringify(options), id).changes > 0
		)
	})()
}

/** Browser-independent dispatch. Only the head of each conversation may claim a run. */
export async function processChatMessageQueue(): Promise<void> {
	if (stopping) return
	await Promise.resolve()
	if (stopping) return
	const userId = currentUserId()
	users.add(userId)
	queueReadyGoals()
	const rows = getSessionsHandle()
		.db.prepare(
			"SELECT * FROM chat_message_queue WHERE status != 'done' ORDER BY CASE WHEN json_extract(options,'$.goalResume') IS NULL THEN 0 ELSE 1 END, id",
		)
		.all() as QueueRow[]
	const seen = new Set<string>()
	for (const row of rows) {
		if (seen.has(row.session_id)) continue
		seen.add(row.session_id)
		const key = `${userId}:${row.session_id}`
		if (workers.has(key) || hasRunningChatRun(row.session_id)) continue
		if (row.status === "failed") continue
		const internal = !!(JSON.parse(row.options) as { goalResume?: GoalResume }).goalResume
		const session = internal
			? (getSessionsHandle().db.prepare("SELECT * FROM sessions WHERE id=?").get(row.session_id) as
					| { id: string; name: string; meta: string; archived_at: number | null }
					| undefined)
			: getChatSession(row.session_id)
		if (
			!session ||
			session.archived_at ||
			(internal ? sessionIsLocked(session) : chatSessionIsLocked(row.session_id))
		)
			continue
		workers.add(key)
		try {
			const db = getSessionsHandle().db
			let options = JSON.parse(row.options) as Omit<NonNullable<JobOwner["continuation"]>, "agentId"> & {
				agentId?: string | null
				resumeJobIds?: string[]
				goalResume?: GoalResume
			}
			if (options.goalResume) {
				const goal = new GoalStore(db).get(row.session_id)
				if (
					goal?.id !== options.goalResume.id ||
					goal.status !== "active" ||
					(row.status !== "running" && goal.revision !== options.goalResume.revision)
				) {
					db.prepare("UPDATE chat_message_queue SET status='done' WHERE id=?").run(row.id)
					workers.delete(key)
					continue
				}
				options.goalResume.revision = goal.revision
			}
			if (row.status === "running" && row.run_id) {
				const run = db.prepare("SELECT status, error FROM chat_run_records WHERE id = ?").get(row.run_id) as
					| { status: string; error: string | null }
					| undefined
				if (run?.status === "done" || run?.status === "cancelled") {
					db.prepare("UPDATE chat_message_queue SET status = 'done', error = NULL WHERE id = ?").run(row.id)
					workers.delete(key)
					continue
				}
				if (run?.status === "error") {
					if (internal) {
						finishInternalGoal(row, run.error ?? run.status)
						workers.delete(key)
						continue
					}
					db.prepare("UPDATE chat_message_queue SET status = 'failed', error = ? WHERE id = ?").run(
						run.error ?? run.status,
						row.id,
					)
					workers.delete(key)
					continue
				}
				const store = new ToolJobStore(db)
				const accepted = store.recoveryJobs(row.run_id, row.session_id)
				options = { ...accepted[0]?.owner.continuation, ...options }
				const ids = [...new Set([...(options.resumeJobIds ?? []), ...accepted.map((job) => job.id)])]
				if (ids.length) {
					options.resumeJobIds = ids
					db.prepare("UPDATE chat_message_queue SET options = ? WHERE id = ?").run(
						JSON.stringify(options),
						row.id,
					)
				}
			}
			if (options.resumeJobIds?.length) {
				const store = new ToolJobStore(db)
				const jobs = options.resumeJobIds.map((id) => store.recoveryStatus(id))
				if (jobs.some((job) => !job))
					throw new Error(
						"An accepted recovery job is unavailable; inspect the saved conversation before retrying",
					)
				if (jobs.some((job) => job!.mode === "wait" && !terminalJobStatuses.includes(job!.status))) {
					workers.delete(key)
					continue
				}
			}
			// Persist the transcript row and its queue link together, so crash recovery cannot duplicate it.
			const messageId = db.transaction(() => {
				const id = internal
					? null
					: (row.message_id ?? appendChatMessage(row.session_id, "user", JSON.parse(row.content))?.id)
				if (!internal && !id) throw new Error("Conversation is unavailable")
				if (id) {
					new GoalStore(db).activateForUserReply(row.session_id, id)
					// A real user turn supersedes queued background continuations, not accepted jobs.
					db.prepare(
						"UPDATE chat_message_queue SET status='done' WHERE session_id=? AND id!=? AND json_extract(options,'$.goalResume') IS NOT NULL",
					).run(row.session_id, row.id)
					const goals = new GoalStore(db)
					const goal = goals.get(row.session_id)
					// New user requests may repeat completed work. Protect only unresolved
					// in-flight/unknown actions; original receipt recovery retains its own IDs.
					const goalJobs =
						goal && goalIsOpen(goal)
							? goals
									.jobs(row.session_id, goal)
									.filter(
										(job) =>
											["queued", "running", "pending", "unknown"].includes(job.status) &&
											!goal.resolved_job_ids.includes(job.id),
									)
							: []
					if (goalJobs.length)
						options.resumeJobIds = [
							...new Set([...(options.resumeJobIds ?? []), ...goalJobs.map((job) => job.id)]),
						]
				}
				db.prepare(
					"UPDATE chat_message_queue SET status = 'running', message_id = ?, error = NULL WHERE id = ?",
				).run(id, row.id)
				return id
			})()
			const { run, completion } = startPersistentChatRun({
				...options,
				agentId: options.agentId ?? undefined,
				sessionId: row.session_id,
				messages:
					internal || options.resumeJobIds?.length
						? []
						: [{ id: messageId!, role: "user", content: JSON.parse(row.content) as MessageContent }],
			})
			db.prepare("UPDATE chat_message_queue SET run_id = ? WHERE id = ?").run(run.id, row.id)
			void completion
				.then(
					() => finishQueuedMessage(userId, row.id, run),
					(error: unknown) => {
						if (internal) {
							runWithUserContext(userId, () => finishInternalGoal(row, String(error)))
							return
						}
						runWithUserContext(userId, () =>
							db
								.prepare("UPDATE chat_message_queue SET status = 'failed', error = ? WHERE id = ?")
								.run(String(error), row.id),
						)
					},
				)
				.finally(() => {
					workers.delete(key)
					if (!stopping)
						void runWithUserContext(userId, () => processChatMessageQueue()).catch((error: unknown) =>
							console.error("Message queue dispatch failed:", error),
						)
				})
		} catch (error) {
			if (internal) {
				finishInternalGoal(row, error instanceof Error ? error.message : String(error))
				workers.delete(key)
				continue
			}
			getSessionsHandle()
				.db.prepare("UPDATE chat_message_queue SET status = 'failed', error = ? WHERE id = ?")
				.run(error instanceof Error ? error.message : String(error), row.id)
			workers.delete(key)
		}
	}
}

function finishQueuedMessage(userId: string, id: number, run: ChatRun) {
	runWithUserContext(userId, () => {
		const row = getSessionsHandle().db.prepare("SELECT * FROM chat_message_queue WHERE id=?").get(id) as QueueRow
		if (!row) return // The conversation may have been deleted while the run was active.
		if (
			(JSON.parse(row.options) as { goalResume?: GoalResume }).goalResume &&
			run.status !== "done" &&
			run.status !== "cancelled"
		) {
			finishInternalGoal(row, run.error ?? run.status)
			return
		}
		getSessionsHandle()
			.db.prepare("UPDATE chat_message_queue SET status = ?, error = ? WHERE id = ?")
			.run(
				run.status === "done" || run.status === "cancelled" ? "done" : "failed",
				run.status === "done" || run.status === "cancelled" ? null : (run.error ?? run.status),
				id,
			)
	})
}

export function startChatMessageQueue(): void {
	users.add(currentUserId())
	if (timer) return
	stopping = false
	const tick = () => {
		for (const userId of users)
			void runWithUserContext(userId, () => processChatMessageQueue()).catch((error: unknown) =>
				console.error("Message queue dispatch failed:", error),
			)
	}
	users.add(currentUserId())
	void loadProfiles()
		.then((profiles) => {
			for (const profile of profiles) users.add(profile.id)
			tick()
		})
		.catch((error: unknown) => console.error("Message queue recovery failed:", error))
	timer = setInterval(tick, 1000)
	timer.unref()
	tick()
}

/** Admit from saved job metadata, using the ordinary queue and its single-run guard. */
function queueReadyGoals(): void {
	const db = getSessionsHandle().db
	const store = new GoalStore(db)
	const rows = db
		.prepare(
			"SELECT id,name,meta,archived_at FROM sessions WHERE archived_at IS NULL AND json_extract(meta,'$.goal.status') IN ('active','waiting')",
		)
		.all() as { id: string; name: string; meta: string; archived_at: number | null }[]
	for (const row of rows) {
		if (sessionIsLocked(row) || workers.has(`${currentUserId()}:${row.id}`) || hasRunningChatRun(row.id)) continue
		if (db.prepare("SELECT 1 FROM chat_message_queue WHERE session_id=? AND status!='done' LIMIT 1").get(row.id))
			continue
		try {
			db.transaction(() => {
				let goal = store.get(row.id)!
				if (goal.status === "waiting" && goal.wait_for === "user") return
				const jobs = store.jobs(row.id, goal)
				const required = goal.status === "waiting" ? goal.waiting_job_ids! : jobs.map((job) => job.id)
				if (required.some((id) => !jobs.some((job) => job.id === id))) {
					store.update(row.id, goal.id, {
						status: "blocked",
						progress: "A saved goal job is unavailable. Inspect the accepted work before resuming.",
					})
					return
				}
				if (
					required.some((id) =>
						jobs.some((job) => job.id === id && !terminalJobStatuses.includes(job.status)),
					)
				) {
					if (goal.status === "active")
						store.update(row.id, goal.id, {
							status: "waiting",
							wait_for: "jobs",
							progress: goal.progress || "Waiting for accepted work to finish.",
						})
					return
				}
				if (goal.status === "waiting") goal = store.update(row.id, goal.id, { status: "active" })
				db.prepare(
					"INSERT OR IGNORE INTO chat_message_queue(request_id,session_id,content,options,created_at) VALUES(?,?,?,?,?)",
				).run(
					`goal:${goal.id}:${goal.revision}`,
					row.id,
					serializeContent(normalizeContent("")),
					JSON.stringify({
						...goal.continuation,
						goalResume: { id: goal.id, revision: goal.revision },
						resumeJobIds: jobs.map((job) => job.id),
					}),
					Date.now(),
				)
			})()
		} catch (error) {
			console.error("Goal continuation admission failed:", error)
		}
	}
}

function finishInternalGoal(row: QueueRow, reason: string): void {
	const db = getSessionsHandle().db
	const store = new GoalStore(db)
	try {
		const goal = store.get(row.session_id)
		if (
			goal?.id === (JSON.parse(row.options) as { goalResume: GoalResume }).goalResume.id &&
			goal.status === "active"
		)
			store.update(row.session_id, goal.id, { status: "blocked", progress: reason.slice(0, 4000) })
	} catch (error) {
		console.error("Could not record the goal continuation failure:", error)
	}
	db.prepare("UPDATE chat_message_queue SET status='done',error=? WHERE id=?").run(reason, row.id)
}

export function stopChatMessageQueue(): void {
	stopping = true
	if (timer) clearInterval(timer)
	timer = null
}
