import { domainQueryAsync } from "$lib/server/core/domain-client"
import { currentUserId } from "$lib/server/core/users"

// Disposable Core exposes its actual public domain dispatch without browser
// admission. Authentication is exercised by the real application fixtures.
export async function domainAPI<T>(
	method: string,
	path: string,
	value: unknown,
	user = currentUserId(),
	headers?: Record<string, string>,
): Promise<T> {
	const reply = await domainQueryAsync<T>({ domain: "_test-http", method, path, value, user, headers })
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), { status: reply.status, body: { message: reply.error } })
	return reply.result
}
