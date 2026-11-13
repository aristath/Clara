import { getSystemErrorName } from "node:util"
import { SoulValidationError } from "../../../../apps/clara-ui/src/browser/index.js"
import { domainQuery, domainQueryAsync, type DomainReply } from "./domain-client.ts"
import { currentUserId } from "./users.ts"

export class IdentityConflictError extends Error {
	readonly status = 409
	readonly body: { message: string }
	constructor() {
		super(
			"Identity changed since this edit started. Your draft is retained; reload the current identity before saving again.",
		)
		this.body = { message: this.message }
	}
}

function result<T>(reply: DomainReply<T>): T {
	for (const warning of reply.warnings ?? []) console.warn(warning)
	if (reply.error !== undefined) {
		if (reply.code === "IDENTITY_CONFLICT") throw new IdentityConflictError()
		if (reply.code === "SOUL_VALIDATION") throw new SoulValidationError(reply.error)
		throw Object.assign(new Error(reply.error), {
			code: reply.errno === undefined ? reply.code : getSystemErrorName(reply.errno),
			errno: reply.errno,
			published: reply.published,
			retryable: reply.retryable,
			...(reply.code === "IDENTITY_INPUT" ? { status: 400, body: { message: reply.error } } : {}),
		})
	}
	return reply.result
}

function request(op: string, args: Record<string, unknown>, user: string) {
	return { ...args, domain: "identity", op, user, now: Date.now() }
}

export function identityCall<T>(op: string, args: Record<string, unknown> = {}, user = currentUserId()): T {
	return result(domainQuery<T>(request(op, args, user)))
}

export async function identityMutation<T>(
	action: string,
	args: Record<string, unknown>,
	user = currentUserId(),
	onDeferred?: () => void,
): Promise<T> {
	let reported = false
	return result(
		await domainQueryAsync<T>(request("mutate", { ...args, action }, user), () => {
			if (reported) return
			reported = true
			console.warn(`Identity ${action} pending; retrying.`)
			onDeferred?.()
		}),
	)
}
