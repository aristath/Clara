import { setTimeout as sleep } from "node:timers/promises"
import { domainQuery, domainQueryAsync } from "../core/domain-client.ts"
import { domainStreamValues } from "../core/domain-stream.ts"
import { currentUserId } from "../core/users.ts"
export type { ActivityEnvelope } from "../../../../apps/clara-ui/src/browser/index.js"
import type { ActivityEnvelope } from "../../../../apps/clara-ui/src/browser/index.js"
export type ActivityListener = (event: ActivityEnvelope) => void

function query<T>(command: string, fields: Record<string, unknown> = {}, user = currentUserId()): T {
	const reply = domainQuery<T>({ domain: "activity", user, request: { command, ...fields } })
	if (reply.error) throw new Error(reply.error)
	return reply.result
}
const received = new Map<string, Set<string>>()
function publish(event: Record<string, unknown>, retain: boolean): Promise<ActivityEnvelope> {
	const user = currentUserId(),
		callId = crypto.randomUUID()
	const receipts = received.get(user) ?? new Set<string>()
	received.set(user, receipts)
	const ack = [...receipts]
	receipts.clear()
	const pending = domainQueryAsync<ActivityEnvelope>({
		domain: "activity",
		user,
		callId,
		request: { command: "emit", event, retain, ack },
	})
		.then((reply) => {
			if (reply.error) throw new Error(reply.error)
			receipts.add(callId)
			return reply.result
		})
		.catch((error: unknown) => {
			for (const id of ack) receipts.add(id)
			throw error
		})
	// Most producers have no result consumer. Native recovery retains transient
	// failures; a permanent failure remains visible without rejecting useful work.
	void pending.catch((error: unknown) => console.warn("Activity publication needs repair:", error))
	return pending
}
export function emitActivity(event: Record<string, unknown>) {
	return publish(event, true)
}
export function emitTransientActivity(event: Record<string, unknown>) {
	return publish(event, false)
}
export function recentActivity(since = 0): ActivityEnvelope[] {
	return query("recent", { since })
}
export function activityReplayState(): { instance: string; first: number; last: number } {
	return query("state")
}
export function activityVisibleToUser(envelope: ActivityEnvelope, user: string) {
	return typeof envelope.event.userId !== "string" || envelope.event.userId === user
}
/** Remaining M5 callbacks consume a native subscription; they own no event ledger. */
export function subscribeActivity(listener: ActivityListener): () => Promise<void> {
	const user = currentUserId()
	const controller = new AbortController()
	let id = query<{ id: string }>("subscribe", {}, user).id
	let stopping = false
	const receiving = (async () => {
		while (!controller.signal.aborted) {
			try {
				for await (const envelope of domainStreamValues<ActivityEnvelope>(
					"/_clara/live/activity",
					{ user, subscription: id },
					controller.signal,
				)) {
					if (controller.signal.aborted) return
					try {
						listener(envelope)
					} catch (error) {
						console.warn("Activity listener failed:", error)
					}
					query("ack", { id, seq: envelope.seq }, user)
				}
				if (stopping) return
			} catch (error) {
				if (controller.signal.aborted) return
				if ((error as { status?: number }).status === 404) {
					if (stopping) return
					try {
						id = query<{ id: string }>("subscribe", {}, user).id
					} catch {
						/* Retry the owner. */
					}
				}
			}
			await sleep(250, undefined, { signal: controller.signal }).catch(() => undefined)
		}
	})()
	return async () => {
		stopping = true
		try {
			query("drain", { id }, user)
			await receiving
			query("unsubscribe", { id }, user)
		} finally {
			controller.abort()
		}
	}
}
