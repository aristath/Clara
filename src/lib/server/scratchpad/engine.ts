import { decodeGoReply, GoTransportError } from "../core/go-engine.ts"
import { domainQuery, domainQueryAsync, type DomainReply } from "../core/domain-client.ts"

function result<T>(reply: DomainReply<T>): T {
	if (reply.syntax !== undefined) JSON.parse(reply.syntax)
	if (reply.error !== undefined) decodeGoReply({ error: reply.error, errno: reply.errno, published: reply.published })
	return reply.result
}
function request(op: string, path: string, root: string, options: Record<string, unknown>) {
	return { ...options, domain: "scratchpad", op, path: String(path ?? ""), root }
}
export function scratchpadPath(path: string, root: string): string {
	const input = request("path", path, root, {})
	try {
		return result(domainQuery<string>(input))
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return result(domainQuery<string>(input))
	}
}
export async function scratchpadQuery<T>(
	op: string,
	path: string,
	root: string,
	options: Record<string, unknown> = {},
): Promise<T> {
	return result(await domainQueryAsync<T>(request(op, path, root, options)))
}
export function scratchpadWrite<T>(
	op: string,
	path: string,
	root: string,
	options: Record<string, unknown>,
): Promise<T> {
	return scratchpadQuery(op, path, root, options)
}
