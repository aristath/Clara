import { loadDeviceSettings } from "../core/settings"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { chatStore } from "./file-store"
import { queueQuery, type QueueRow } from "./queue-store"
import { currentUserId, loadProfiles, runWithUserContext } from "../core/users"
import { normalizeContent, serializeContent, type MessageContent } from "$lib/types/chat"
import { chatSessionIsLocked } from "./sessions"
import { getChatRun, hasRunningChatRun, startPersistentChatRun } from "./runner"
import { steerChatRun } from "./run-state"
import type { ChatRunPhase } from "@clara/shared"
import type { ChatRun } from "./run-state"
import { JobStorageError } from "../tools/jobs/records.ts"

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

function queueRequest<T>(command: string, input: QueueChatInput, fields: Record<string, unknown> = {}): T {
	try {
		return queueQuery(command, {
			requestId: input.requestId,
			sessionId: input.sessionId,
			content: serializeContent(input.content),
			options: JSON.stringify({ temperature: input.temperature, agentId: input.agentId, skillId: input.skillId }),
			now: Date.now(),
			...fields,
		})
	} catch (error) {
		if (error instanceof Error && error.message === "requestId was already used for a different message")
			throw new QueueConflictError(error.message)
		throw error
	}
}
export function queueChatMessage(input: QueueChatInput): QueuedChatMessage {
	const row = queueRequest<QueueRow>("accept", input)
	users.add(currentUserId())
	return view(row)
}
export function listQueuedChatMessages(sessionId: string): QueuedChatMessage[] {
	return queueQuery<QueueRow[]>("visible", { sessionId }).map(view)
}

/** Current run and queued user messages, independent of the browser connection. */
export function getChatQueueState(sessionId: string) {
	const run = getChatRun(null, sessionId)
	const active = run?.status === "running" ? run : null
	const pending = new Set(active?.steeringQueue.map((row) => row.messageId) ?? [])
	if (active) {
		for (const id of queueQuery<number[]>("steers", { sessionId, runId: active.id })) pending.add(id)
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
export async function trySteerChatMessage(input: QueueChatInput & { sessionId: string }): Promise<number | null> {
	let result: { receipt: QueueRow | null }
	try {
		result = await steerChatRun<{ receipt: QueueRow | null }>(
			input.sessionId,
			input.content,
			input.requestId,
			JSON.stringify({ temperature: input.temperature, agentId: input.agentId, skillId: input.skillId }),
		)
	} catch (error) {
		if (error instanceof Error && error.message === "requestId was already used for a different message")
			throw new QueueConflictError(error.message)
		throw error
	}
	if (result.receipt) users.add(currentUserId())
	return result.receipt?.message_id ?? null
}
export function retryQueuedChatMessage(id: number, sessionId: string): boolean {
	const files = getToolJobStore().files
	try {
		return files.request("queueRetry", { id, sessionId })
	} catch (error) {
		if (!(error instanceof JobStorageError)) throw error
		return files.request("queueRetry", { id, sessionId, recovering: true })
	}
}

/** Browser-independent dispatch. Only the head of each conversation may claim a run. */
export async function processChatMessageQueue(): Promise<void> {
	if (stopping) return
	await Promise.resolve()
	if (stopping) return
	const userId = currentUserId()
	users.add(userId)
	const candidates = queueQuery<{ ids: string[]; errors: { id: string; error: string }[] }>("candidates")
	for (const failure of candidates.errors) console.error("Message queue deferred", failure.id, failure.error)
	for (const sessionId of candidates.ids) {
		const key = `${userId}:${sessionId}`
		if (workers.has(key)) continue
		try {
			const plan = getToolJobStore().files.request<{
				notifyMessage?: boolean
				run?: { body: Parameters<typeof startPersistentChatRun>[0]; runId: string; queueId: number }
			}>("queuePlan", {
				sessionId,
				running: hasRunningChatRun(sessionId),
				locked: chatSessionIsLocked(sessionId),
				privateEnabled: loadDeviceSettings().subconsciousEnabled !== false,
			})
			if (!plan.run) continue
			const claim = plan.run
			workers.add(key)
			chatStore().notifyNativeSessionChange(plan.notifyMessage ? sessionId : undefined)
			const { run, completion } = await startPersistentChatRun(claim.body, claim.runId)
			void completion
				.then(
					() => finishQueuedMessage(userId, claim.queueId, run),
					(error: unknown) =>
						runWithUserContext(userId, () =>
							queueQuery("finish", {
								id: claim.queueId,
								runId: run.id,
								status: "error",
								error: String(error),
							}),
						),
				)
				.catch((error: unknown) => console.error("Message queue completion deferred", sessionId, error))
				.finally(() => {
					workers.delete(key)
					if (!stopping)
						void runWithUserContext(userId, processChatMessageQueue).catch((error: unknown) =>
							console.error("Message queue dispatch failed:", error),
						)
				})
		} catch (error) {
			workers.delete(key)
			console.error("Message queue deferred", sessionId, error)
		}
	}
}

function finishQueuedMessage(userId: string, id: number, run: ChatRun) {
	runWithUserContext(userId, () => queueQuery("finish", { id, runId: run.id, status: run.status, error: run.error }))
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
