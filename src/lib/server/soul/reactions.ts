import { getSystemErrorName } from "node:util"
import { conversationStateQuery } from "../chat/state-engine.ts"
import { conversationQuery } from "../chat/conversation-engine.ts"
import { chatStore } from "../chat/file-store.ts"
import { ChatFileError } from "../chat/document.ts"
import { GoTransportError } from "../core/go-engine.ts"
import { currentUserId } from "../core/users.ts"

export interface ReactionReview {
	userId: string
	reactions: unknown[]
	observed: unknown[]
	guard: unknown
}

interface Reply<T> {
	value: { value: T; changed: string[]; warnings?: string[] } | null
	guard: unknown
	error?: string
	errno?: number
	storage?: boolean
	retry?: boolean
	changed?: boolean
	historyError?: string
}

/** A review retains its own native observations across asynchronous calls and worker replacement. */
async function query<T>(
	userId: string,
	operation: string,
	fields: Record<string, unknown> = {},
	signal?: AbortSignal,
): Promise<{ value: T; guard: unknown }> {
	signal?.throwIfAborted()
	const files = chatStore(userId)
	const request = {
		op: "autonomy",
		action: "mutation",
		command: "reaction-review",
		directory: files.directory,
		userId,
		operation,
		updateReadState: files.notificationsEnabled,
		now: Date.now(),
		...fields,
	}
	// Inherit the existing owner's historical directory observation before yielding.
	// Each review keeps that native snapshot through asynchronous work and recovery.
	let guard =
		fields.guard ??
		conversationStateQuery<{ value: unknown }>("mutation", {
			directory: files.directory,
			userId,
			command: "reaction-review",
			operation: "observe",
		}).value
	let recovering = false
	let changed = false
	try {
		for (let attempt = 0; ; attempt++) {
			let reply: Reply<T>
			try {
				reply = await conversationQuery.async<Reply<T>>({ ...request, guard, recovering })
			} catch (error) {
				changed ||= operation === "ack"
				if (attempt === 0 && error instanceof GoTransportError && error.recoverable) {
					recovering = true
					continue
				}
				throw error
			}
			guard = reply.guard
			changed ||= !!reply.changed || !!reply.value?.changed.length
			for (const warning of reply.value?.warnings ?? [])
				console.warn(`Reaction review deferred damaged history: ${warning}`)
			if (reply.error !== undefined) {
				if (attempt === 0 && reply.retry) {
					recovering = true
					continue
				}
				const error = Object.assign(new Error(reply.error), {
					storage: reply.storage,
					errno: reply.errno,
					code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
				})
				throw reply.historyError ? new ChatFileError(reply.historyError, error) : error
			}
			return { value: reply.value!.value, guard }
		}
	} finally {
		if (changed) files.notifyNativeSessionChange()
	}
}

export async function prepareReactionReview(signal?: AbortSignal): Promise<ReactionReview> {
	const userId = currentUserId()
	const result = await query<{ reactions: unknown[]; observed: unknown[] }>(userId, "prepare", {}, signal)
	return { userId, ...result.value, guard: result.guard }
}

export async function acknowledgeReactionReview(review: ReactionReview, signal?: AbortSignal): Promise<void> {
	await query(review.userId, "ack", { observed: review.observed, guard: review.guard }, signal)
}

/** The maintenance CLI keeps its original public rows; native code owns their interpretation. */
export async function reactionCommand(
	userId: string,
	command: "count" | "list" | "mark",
	fields: Record<string, unknown>,
) {
	if (command !== "mark") return (await query<unknown>(userId, command, fields)).value
	const prepared = await query<{ observed: unknown[] }>(userId, "prepare-ack", fields)
	return (await query<unknown>(userId, "ack", { ...prepared.value, guard: prepared.guard })).value
}
