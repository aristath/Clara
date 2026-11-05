import { getSystemErrorName } from "node:util"
import { domainQuery, domainQueryAsync, type DomainReply } from "../core/domain-client.ts"

function result<T>(reply: DomainReply<T>): T {
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), {
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
			errno: reply.errno,
			retryable: reply.retryable,
		})
	return reply.result
}

export function instructionsCall<T>(op: string, args: Record<string, unknown> = {}): T {
	return result(domainQuery<T>({ ...args, domain: "instructions", op, now: Date.now() }))
}
export async function instructionsRead<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
	return result(await domainQueryAsync<T>({ ...args, domain: "instructions", op, now: Date.now() }))
}
