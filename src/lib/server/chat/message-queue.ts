import { getUserStateHandle } from "../core/user-db"
import { chatStore } from "./file-store"
import { getChatRunRecord } from "../observability/chat-run-history"
import {
	queuedRecords,
	queueRecord,
	queueReceipt,
	updateQueueRecord,
	createQueueRecord,
	type QueueRow,
} from "./queue-store"
import { currentUserId, loadProfiles, runWithUserContext } from "../core/users"
import { normalizeContent, serializeContent, type MessageContent } from "$lib/types/chat"
import { chatSessionIsLocked, createChatSession, getChatSession } from "./sessions"
import { enqueueSteer, getChatRun, getSteerableChatRun, hasRunningChatRun, startPersistentChatRun } from "./runner"
import type { ChatRunPhase } from "@clara/shared"
import type { ChatRun } from "./run-state"
import { ToolJobStore, terminalJobStatuses, type JobOwner } from "../tools/jobs/store"
import { GoalStore, goalIsOpen, type GoalResume } from "./goals"
import { sessionIsLocked, parseSessionMetadata } from "./privacy"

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
	const existing = queueReceipt(input.requestId)
	if (existing) {
		if (
			(input.sessionId != null && existing.session_id !== input.sessionId) ||
			existing.content !== serializeContent(input.content)
		)
			throw new QueueConflictError("requestId was already used for a different message")
		return view(existing)
	}
	const sessionId = input.sessionId ?? createChatSession(undefined).id
	if (!chatStore().session(sessionId)) throw new Error("Conversation is unavailable")
	const row = createQueueRecord({
		request_id: input.requestId,
		session_id: sessionId,
		content: serializeContent(input.content),
		options: JSON.stringify({ temperature: input.temperature, agentId: input.agentId, skillId: input.skillId }),
		status: "queued",
		message_id: null,
		run_id: null,
		error: null,
		created_at: Date.now(),
	})
	users.add(currentUserId())
	return view(row)
}
export function listQueuedChatMessages(sessionId: string): QueuedChatMessage[] {
	const cutoff = historyQueueCutoff(chatStore().session(sessionId)?.meta)
	return queuedRecords()
		.filter(
			(row) =>
				row.session_id === sessionId &&
				row.id > cutoff &&
				row.status !== "done" &&
				!(JSON.parse(row.options) as { goalResume?: unknown }).goalResume,
		)
		.map(view)
}

/** Run state also covers goal continuations, whose internal queue entries are hidden. */
export function getChatQueueState(sessionId: string) {
	const run = getChatRun(null, sessionId)
	const active = run?.status === "running" ? run : null
	const pending = new Set(active?.steeringQueue.map((row) => row.messageId) ?? [])
	if (active) {
		const receipts = queuedRecords().filter(
			(row) =>
				row.session_id === sessionId &&
				row.run_id === active.id &&
				row.status === "done" &&
				row.message_id !== null,
		)
		for (const row of receipts) pending.add(row.message_id!)
		for (const event of active.streamEvents)
			if (event.type === "steer") for (const id of event.deliveredIds) pending.delete(id)
	}
	return {
		messages: listQueuedChatMessages(sessionId),
		historyRevision: chatStore().historyRevision(sessionId),
		run: active ? { id: active.id, assistantMessageId: active.assistantMessageId, phase: active.phase } : null,
		pendingSteerIds: [...pending],
	}
}

/** Reuse the durable send receipt for retry-safe delivery into an active run. */
export function trySteerChatMessage(input: QueueChatInput & { sessionId: string }): number | null {
	const existing = queueReceipt(input.requestId)
	if (existing) {
		if (existing.session_id !== input.sessionId || existing.content !== serializeContent(input.content))
			throw new QueueConflictError("requestId was already used for a different message")
		if (existing.message_id !== null) return existing.message_id
	}
	const run = getSteerableChatRun(input.sessionId)
	if (!run) return null
	const receipt = queueChatMessage(input)
	const message = chatStore().appendMessage(input.sessionId, "user", input.content, { requestId: input.requestId })
	if (!message) throw new Error("Conversation is unavailable")
	new GoalStore(getUserStateHandle().db).activateForUserReply(input.sessionId, message.id)
	updateQueueRecord(receipt.id, { status: "done", message_id: message.id, run_id: run.id })
	enqueueSteer(run, { messageId: message.id, content: input.content })
	return message.id
}
export function retryQueuedChatMessage(id: number, sessionId: string): boolean {
	const row = queueRecord(id)
	if (row?.session_id !== sessionId || row.status !== "failed") return false
	const options = JSON.parse(row.options) as { resumeJobIds?: string[] }
	const accepted = row.run_id ? new ToolJobStore(getUserStateHandle().db).recoveryJobs(row.run_id, sessionId) : []
	const ids = [...new Set([...(options.resumeJobIds ?? []), ...accepted.map((job) => job.id)])]
	if (ids.length) options.resumeJobIds = ids
	return updateQueueRecord(id, { status: "queued", error: null, run_id: null, options: JSON.stringify(options) })
}

/** Browser-independent dispatch. Only the head of each conversation may claim a run. */
export async function processChatMessageQueue(): Promise<void> {
	if (stopping) return
	await Promise.resolve()
	if (stopping) return
	const userId = currentUserId()
	users.add(userId)
	queueReadyGoals()
	const rows = queuedRecords()
		.filter((row) => row.status !== "done")
		.sort(
			(a, b) =>
				Number(Boolean((JSON.parse(a.options) as { goalResume?: unknown }).goalResume)) -
					Number(Boolean((JSON.parse(b.options) as { goalResume?: unknown }).goalResume)) || a.id - b.id,
		)
	const seen = new Set<string>()
	const sessions = new Map(
		chatStore()
			.sessions()
			.map((session) => [session.id, session]),
	)
	for (const row of rows) {
		const savedSession = sessions.get(row.session_id)
		if (savedSession?.history_error) continue
		const cutoff = historyQueueCutoff(savedSession?.meta)
		if (row.id <= cutoff) {
			updateQueueRecord(row.id, { status: "done", error: "Conversation history was edited" })
			continue
		}
		if (seen.has(row.session_id)) continue
		seen.add(row.session_id)
		const key = `${userId}:${row.session_id}`
		if (workers.has(key) || hasRunningChatRun(row.session_id)) continue
		if (row.status === "failed") continue
		const internal = !!(JSON.parse(row.options) as { goalResume?: GoalResume }).goalResume
		const session = internal ? chatStore().session(row.session_id) : getChatSession(row.session_id)
		if (
			!session ||
			session.archived_at ||
			(internal ? sessionIsLocked(session) : chatSessionIsLocked(row.session_id))
		)
			continue
		workers.add(key)
		try {
			const db = getUserStateHandle().db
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
					updateQueueRecord(row.id, { status: "done" })
					workers.delete(key)
					continue
				}
				options.goalResume.revision = goal.revision
			}
			if (row.status === "running" && row.run_id) {
				const run = getChatRunRecord(row.run_id, true)
				if (run?.status === "done" || run?.status === "cancelled") {
					updateQueueRecord(row.id, { status: "done", error: null })
					workers.delete(key)
					continue
				}
				if (run?.status === "error") {
					if (internal) {
						finishInternalGoal(row, run.error ?? run.status)
						workers.delete(key)
						continue
					}
					updateQueueRecord(row.id, { status: "failed", error: run.error ?? run.status })
					workers.delete(key)
					continue
				}
				const store = new ToolJobStore(db)
				const accepted = store.recoveryJobs(row.run_id, row.session_id)
				options = { ...accepted[0]?.owner.continuation, ...options }
				const ids = [...new Set([...(options.resumeJobIds ?? []), ...accepted.map((job) => job.id)])]
				if (ids.length) {
					options.resumeJobIds = ids
					updateQueueRecord(row.id, { options: JSON.stringify(options) })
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
			// The request identity makes transcript append replay-safe across a crash before receipt linkage.
			const messageId = (() => {
				const id = internal
					? null
					: (row.message_id ??
						chatStore().appendMessage(row.session_id, "user", JSON.parse(row.content), {
							requestId: row.request_id,
						})?.id)
				if (!internal && !id) throw new Error("Conversation is unavailable")
				if (id) {
					new GoalStore(db).activateForUserReply(row.session_id, id)
					// A real user turn supersedes queued background continuations, not accepted jobs.
					for (const other of queuedRecords())
						if (
							other.session_id === row.session_id &&
							other.id !== row.id &&
							(JSON.parse(other.options) as { goalResume?: unknown }).goalResume
						)
							updateQueueRecord(other.id, { status: "done" })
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
				updateQueueRecord(row.id, { status: "running", message_id: id ?? null, error: null })
				return id
			})()
			const runId = crypto.randomUUID()
			updateQueueRecord(row.id, { run_id: runId })
			const { run, completion } = startPersistentChatRun(
				{
					...options,
					agentId: options.agentId ?? undefined,
					sessionId: row.session_id,
					messages:
						internal || options.resumeJobIds?.length
							? []
							: [{ id: messageId!, role: "user", content: JSON.parse(row.content) as MessageContent }],
				},
				runId,
			)
			updateQueueRecord(row.id, { run_id: run.id })
			void completion
				.then(
					() => finishQueuedMessage(userId, row.id, run),
					(error: unknown) => {
						if (internal) {
							runWithUserContext(userId, () => finishInternalGoal(row, String(error)))
							return
						}
						runWithUserContext(userId, () =>
							updateQueueRecord(row.id, { status: "failed", error: String(error) }),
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
			updateQueueRecord(row.id, {
				status: "failed",
				error: error instanceof Error ? error.message : String(error),
			})
			workers.delete(key)
		}
	}
}

function finishQueuedMessage(userId: string, id: number, run: ChatRun) {
	runWithUserContext(userId, () => {
		const row = queueRecord(id)
		if (!row) return // The conversation may have been deleted while the run was active.
		if (
			(JSON.parse(row.options) as { goalResume?: GoalResume }).goalResume &&
			run.status !== "done" &&
			run.status !== "cancelled"
		) {
			finishInternalGoal(row, run.error ?? run.status)
			return
		}
		updateQueueRecord(id, {
			status: run.status === "done" || run.status === "cancelled" ? "done" : "failed",
			error: run.status === "done" || run.status === "cancelled" ? null : (run.error ?? run.status),
		})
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
	const db = getUserStateHandle().db
	const store = new GoalStore(db)
	const rows = chatStore()
		.sessions()
		.filter(
			(chat) =>
				!chat.history_error &&
				!chat.archived_at &&
				["active", "waiting"].includes(
					String((parseSessionMetadata(chat.meta).goal as { status?: string } | undefined)?.status),
				),
		)
	for (const row of rows) {
		if (sessionIsLocked(row) || workers.has(`${currentUserId()}:${row.id}`) || hasRunningChatRun(row.id)) continue
		if (queuedRecords().some((entry) => entry.session_id === row.id && entry.status !== "done")) continue
		try {
			;(() => {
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
				const requestId = `goal:${goal.id}:${goal.revision}`
				if (!queueReceipt(requestId))
					createQueueRecord({
						request_id: requestId,
						session_id: row.id,
						content: serializeContent(normalizeContent("")),
						options: JSON.stringify({
							...goal.continuation,
							goalResume: { id: goal.id, revision: goal.revision },
							resumeJobIds: jobs.map((job) => job.id),
						}),
						created_at: Date.now(),
						status: "queued",
						message_id: null,
						run_id: null,
						error: null,
					})
			})()
		} catch (error) {
			console.error("Goal continuation admission failed:", error)
		}
	}
}

function finishInternalGoal(row: QueueRow, reason: string): void {
	const db = getUserStateHandle().db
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
	updateQueueRecord(row.id, { status: "done", error: reason })
}

export function stopChatMessageQueue(): void {
	stopping = true
	if (timer) clearInterval(timer)
	timer = null
}

function historyQueueCutoff(meta: string | undefined): number {
	const cutoff = parseSessionMetadata(meta).history_queue_cutoff
	return typeof cutoff === "number" && Number.isSafeInteger(cutoff) && cutoff >= 0 ? cutoff : 0
}
