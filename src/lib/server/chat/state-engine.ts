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
	numbers?: SpecialNumber[]
}
let guard: unknown
/** The conversation owner authors and validates its own retained observations. */
export function conversationStateQuery<T>(
	action: string,
	fields: Record<string, unknown> = {},
	changed?: () => void,
): T {
	const filesystem = fields.directory !== undefined || ["observe", "plan", "settle"].includes(action)
	const request = { op: "autonomy", action, ...fields, ...(filesystem ? { guard } : {}) }
	let reply: Reply<T>
	let reconnected = false
	try {
		reply = conversationQuery<Reply<T>>(encodeGoValues(request))
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		// One reconnect only. Native transitions reconcile the same intent; repeated
		// outages return to the scheduler/tool recovery rather than blocking Core.
		reconnected = true
		reply = conversationQuery<Reply<T>>(encodeGoValues({ ...request, recovering: true }))
	}
	if (filesystem) guard = reply.guard
	if (reply.error !== undefined && reply.retry) {
		if (reply.changed) changed?.()
		reply = conversationQuery<Reply<T>>(
			encodeGoValues({ ...request, ...(filesystem ? { guard } : {}), recovering: true }),
		)
		if (filesystem) guard = reply.guard
	}
	if (reply.changed || reconnected) changed?.()
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), {
			errno: reply.errno,
			storage: reply.storage,
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
		})
	return decodeGoValues(reply).value
}
