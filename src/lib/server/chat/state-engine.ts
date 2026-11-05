import { setTimeout as sleep } from "node:timers/promises"
import { encodeGoValues, decodeGoValues, type SpecialNumber } from "../core/go-values.ts"
import { getSystemErrorName } from "node:util"
import { GoTransportError } from "../core/go-engine.ts"
import { conversationQuery } from "./conversation-engine.ts"

interface Reply<T> {
	value: T
	guard: unknown
	error?: string
	errno?: number
	changed?: boolean
	retry?: boolean
	storage?: boolean
	conflict?: boolean
	historyError?: string
	numbers?: SpecialNumber[]
}
let guard: unknown
/** Job-owned admissions share the queue owner's retained observations. */
export function conversationGuardedQuery<T extends { guard?: unknown }>(request: Record<string, unknown>): T {
	const reply = conversationQuery<T>({ ...request, guard })
	if (reply.guard !== undefined) guard = reply.guard
	return reply
}
/** The conversation owner authors and validates its own retained observations. */
export function conversationStateQuery<T>(
	action: string,
	fields: Record<string, unknown> = {},
	changed?: () => void,
): T {
	const filesystem = fields.directory !== undefined || ["observe", "plan", "settle", "push-runtime"].includes(action)
	const request = { op: "autonomy", action, ...fields }
	const query = filesystem ? conversationGuardedQuery : conversationQuery
	let reply: Reply<T>
	let reconnected = false
	try {
		reply = query<Reply<T>>(encodeGoValues(request))
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		// One reconnect only. Native transitions reconcile the same intent; repeated
		// outages return to the scheduler/tool recovery rather than blocking Core.
		reconnected = true
		reply = query<Reply<T>>(encodeGoValues({ ...request, recovering: true }))
	}
	if (reply.error !== undefined && reply.retry) {
		if (reply.changed) changed?.()
		reply = query<Reply<T>>(encodeGoValues({ ...request, recovering: true }))
	}
	if (reply.changed || reconnected) changed?.()
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), {
			errno: reply.errno,
			storage: reply.storage,
			conflict: reply.conflict,
			historyError: reply.historyError,
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
		})
	return decodeGoValues(reply).value
}

/** Retain accepted local work while its native owner or storage recovers. */
export async function persistConversationState<T>(work: (recovering: boolean) => T, signal?: AbortSignal): Promise<T> {
	let recovering = false
	for (;;) {
		try {
			return work(recovering)
		} catch (error) {
			if (
				!(error instanceof GoTransportError && error.recoverable) &&
				!(error instanceof Error && (error as Error & { storage?: boolean }).storage)
			)
				throw error
			if (!recovering) console.warn("Conversation work retained; waiting for storage recovery.", error)
			recovering = true
			await sleep(250, undefined, { signal })
		}
	}
}
