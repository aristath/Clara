import { loadDeviceSettings } from "../core/settings"
import { isInternalSessionMetadata } from "./internal-sessions"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { chatStore } from "./file-store"
import { confirmDocumentPublication } from "./document.ts"
import { getChatRunRecord } from "../observability/chat-run-history"
import {
	queuedRecords,
	queueRecord,
	queueReceipt,
	updateQueueRecord,
	createQueueRecord,
	queueContentMatches,
	type QueueRow,
} from "./queue-store"
import { currentUserId, loadProfiles, runWithUserContext } from "../core/users"
import { normalizeContent, serializeContent, type MessageContent } from "$lib/types/chat"
import { chatSessionIsLocked, createChatSession, getChatSession } from "./sessions"
import { enqueueSteer, getChatRun, getSteerableChatRun, hasRunningChatRun, startPersistentChatRun } from "./runner"
import type { ChatRunPhase } from "@clara/shared"
import type { ChatRun } from "./run-state"
import { terminalJobStatuses, type JobOwner } from "../tools/jobs/store"
import { parseSessionMetadata } from "./privacy"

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
			!queueContentMatches(existing, serializeContent(input.content))
		)
			throw new QueueConflictError("requestId was already used for a different message")
		confirmDocumentPublication(chatStore().directory, existing.session_id)
		users.add(currentUserId())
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
		.filter((row) => row.session_id === sessionId && row.id > cutoff && row.status !== "done")
		.map(view)
}

/** Current run and queued user messages, independent of the browser connection. */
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
		if (existing.session_id !== input.sessionId || !queueContentMatches(existing, serializeContent(input.content)))
			throw new QueueConflictError("requestId was already used for a different message")
		if (existing.message_id !== null) return existing.message_id
	}
	const run = getSteerableChatRun(input.sessionId)
	if (!run) return null
	const receipt = queueChatMessage(input)
	const message = chatStore().appendMessage(input.sessionId, "user", input.content, { requestId: input.requestId })
	if (!message) throw new Error("Conversation is unavailable")
	updateQueueRecord(receipt.id, { status: "done", message_id: message.id, run_id: run.id })
	enqueueSteer(run, { messageId: message.id, createdAt: message.created_at, content: input.content })
	return message.id
}
export function retryQueuedChatMessage(id: number, sessionId: string): boolean {
	const row = queueRecord(id)
	if (row?.session_id !== sessionId || row.status !== "failed") return false
	const options = JSON.parse(row.options) as { resumeJobIds?: string[] }
	const accepted = row.run_id ? getToolJobStore().recoveryJobs(row.run_id, sessionId) : []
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
	const rows = queuedRecords()
		.filter((row) => row.status !== "done")
		.sort((a, b) => a.id - b.id)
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
		const session = getChatSession(row.session_id)
		if (!session || session.archived_at || chatSessionIsLocked(row.session_id)) continue
		if (isInternalSessionMetadata(session.meta) && loadDeviceSettings().subconsciousEnabled === false) continue
		workers.add(key)
		try {
			const db = getToolJobStore()
			let options = JSON.parse(row.options) as Omit<NonNullable<JobOwner["continuation"]>, "agentId"> & {
				agentId?: string | null
				resumeJobIds?: string[]
			}
			if (row.status === "running" && row.run_id) {
				const run = getChatRunRecord(row.run_id, true)
				if (run?.status === "done" || run?.status === "cancelled") {
					updateQueueRecord(row.id, { status: "done", error: null })
					workers.delete(key)
					continue
				}
				if (run?.status === "error") {
					updateQueueRecord(row.id, { status: "failed", error: run.error ?? run.status })
					workers.delete(key)
					continue
				}
				const store = db
				const accepted = store.recoveryJobs(row.run_id, row.session_id)
				options = { ...accepted[0]?.owner.continuation, ...options }
				const ids = [...new Set([...(options.resumeJobIds ?? []), ...accepted.map((job) => job.id)])]
				if (ids.length) {
					options.resumeJobIds = ids
					updateQueueRecord(row.id, { options: JSON.stringify(options) })
				}
			}
			if (options.resumeJobIds?.length) {
				const store = db
				const jobs = options.resumeJobIds.map((id) => store.recoveryStatus(id))
				if (jobs.some((job) => !job))
					throw new Error(
						"An accepted recovery job is unavailable; inspect the saved conversation before retrying",
					)
				if (jobs.some((job) => !terminalJobStatuses.includes(job!.status))) {
					workers.delete(key)
					continue
				}
			}
			// The request identity makes transcript append replay-safe across a crash before receipt linkage.
			const messageId =
				row.message_id ??
				chatStore().appendMessage(row.session_id, "user", JSON.parse(row.content), {
					requestId: row.request_id,
				})?.id
			if (!messageId) throw new Error("Conversation is unavailable")
			updateQueueRecord(row.id, { status: "running", message_id: messageId, error: null })
			const runId = crypto.randomUUID()
			updateQueueRecord(row.id, { run_id: runId })
			const { run, completion } = startPersistentChatRun(
				{
					...options,
					agentId: options.agentId ?? undefined,
					sessionId: row.session_id,
					messages: options.resumeJobIds?.length
						? []
						: [{ id: messageId, role: "user", content: JSON.parse(row.content) as MessageContent }],
				},
				runId,
			)
			updateQueueRecord(row.id, { run_id: run.id })
			void completion
				.then(
					() => finishQueuedMessage(userId, row.id, run),
					(error: unknown) => {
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

export function stopChatMessageQueue(): void {
	stopping = true
	if (timer) clearInterval(timer)
	timer = null
}

function historyQueueCutoff(meta: string | undefined): number {
	const cutoff = parseSessionMetadata(meta).history_queue_cutoff
	return typeof cutoff === "number" && Number.isSafeInteger(cutoff) && cutoff >= 0 ? cutoff : 0
}
