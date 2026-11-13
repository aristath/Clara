import { getToolJobStore } from "../tools/jobs/runtime-store"
import { chatStore } from "./file-store"
import { queueQuery, type QueueRow } from "./queue-store"
import { domainQueryAsync } from "../core/domain-client"
import { normalizeContent, serializeContent, type MessageContent } from "$lib/types/chat"
import { getChatRunAsync, steerChatRun, type ChatRun } from "./run-state"
import type { ChatRunPhase } from "../../../../apps/clara-ui/src/browser/index.js"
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

let starting: Promise<void> | undefined

function view(row: QueueRow, run: ChatRun | null): QueuedChatMessage {
	return {
		id: row.id,
		requestId: row.request_id,
		sessionId: row.session_id,
		content: normalizeContent(JSON.parse(row.content)),
		status: row.status,
		messageId: row.message_id,
		runId: row.run_id,
		phase:
			row.status === "running" &&
			run?.id === row.run_id &&
			run.sessionId === row.session_id &&
			run.status === "running"
				? run.phase
				: null,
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
async function queueView(row: QueueRow, signal?: AbortSignal): Promise<QueuedChatMessage> {
	return view(row, row.status === "running" && row.run_id ? await getChatRunAsync(row.run_id, null, signal) : null)
}

export async function queueChatMessage(input: QueueChatInput, signal?: AbortSignal): Promise<QueuedChatMessage> {
	const row = queueRequest<QueueRow>("accept", input)
	return queueView(row, signal)
}
export async function listQueuedChatMessages(sessionId: string): Promise<QueuedChatMessage[]> {
	return Promise.all(queueQuery<QueueRow[]>("visible", { sessionId }).map((row) => queueView(row)))
}

/** Current run and queued user messages, independent of the browser connection. */
export async function getChatQueueState(sessionId: string, signal?: AbortSignal) {
	const run = await getChatRunAsync(null, sessionId, signal)
	const active = run?.status === "running" ? run : null
	const pending = new Set(active?.steeringQueue.map((row) => row.messageId) ?? [])
	if (active) {
		for (const id of queueQuery<number[]>("steers", { sessionId, runId: active.id })) pending.add(id)
		for (const event of active.streamEvents)
			if (event.type === "steer") for (const id of event.deliveredIds) pending.delete(id)
	}
	return {
		messages: queueQuery<QueueRow[]>("visible", { sessionId }).map((row) => view(row, active)),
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

async function lifecycle(command: string): Promise<void> {
	const reply = await domainQueryAsync({ domain: "chat-queue", command })
	if (reply.error) throw new Error(reply.error)
}

/** Await this profile's native admission pass, not its model responses. */
export function processChatMessageQueue(): Promise<void> {
	return lifecycle("tick")
}

export function startChatMessageQueue(): void {
	const task = lifecycle("start")
	starting ??= task
	void task.catch((error: unknown) => console.warn("Chat queue start deferred:", error))
}

export async function stopChatMessageQueue(): Promise<void> {
	await starting?.catch(() => undefined)
	await lifecycle("stop")
	starting = undefined
}
