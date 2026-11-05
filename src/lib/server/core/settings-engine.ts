import { getSystemErrorName } from "node:util"
import { domainQuery, domainQueryAsync, type DomainReply } from "./domain-client.ts"

export class SettingsPublishedError extends Error {
	readonly #result: unknown
	constructor(result: unknown) {
		super("Settings were applied, but saving did not finish. Please retry saving.")
		this.#result = result
	}
	get result(): unknown {
		return this.#result
	}
}

function result<T>(reply: DomainReply<T>): T {
	if (reply.error !== undefined) {
		if (reply.published) throw new SettingsPublishedError(reply.result)
		throw Object.assign(new Error(reply.error), {
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
			errno: reply.errno,
			retryable: reply.retryable,
		})
	}
	return reply.result
}

export function settingsCall<T>(op: string, args: Record<string, unknown> = {}): T {
	return result(domainQuery<T>({ ...args, domain: "settings", op }))
}
export async function settingsMutation<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
	return result(await domainQueryAsync<T>({ ...args, domain: "settings", op }))
}
