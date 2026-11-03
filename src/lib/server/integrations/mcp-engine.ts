import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { createGoQuery, GoTransportError } from "../core/go-engine"

interface State {
	version: number
	generations: { id: string }[]
}
export const mcpGenerationIds = () => new Set(state?.generations.map((g) => g.id))
interface Reply<T> {
	value: T
	state: State
	error?: string
	reason?: string
	timeout?: boolean
	outcomeUnknown?: boolean
}
const query = createGoQuery(
	() => join(appRoot(), ".bin/mcp-client"),
	() => join(appRoot(), "scripts/go-store-worker.mjs"),
)
let state: State | undefined
function receive<T>(reply: Reply<T>): T {
	if (!state || reply.state.version >= state.version) state = reply.state
	if (reply.error)
		throw Object.assign(new Error(reply.error), {
			reason: reply.reason,
			timeout: reply.timeout,
			outcomeUnknown: reply.outcomeUnknown,
		})
	return reply.value
}
/** Control recovery restores connections and leases, never tool invocations. */
export function mcpQuery<T>(op: string, fields: Record<string, unknown> = {}): T {
	try {
		return receive(query<Reply<T>>({ op, ...fields, state }))
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return receive(query<Reply<T>>({ op, ...fields, state }))
	}
}
export async function mcpQueryAsync<T>(
	op: string,
	fields: Record<string, unknown> = {},
	signal?: AbortSignal,
): Promise<T> {
	const requestId = randomUUID()
	const abort = () => {
		try {
			mcpQuery("cancel", { requestId })
		} catch {
			/* The disconnected owner already rejected its pending calls. */
		}
	}
	signal?.addEventListener("abort", abort, { once: true })
	try {
		const work = () => query.async<Reply<T>>({ op, ...fields, requestId, state })
		let reply: Reply<T>
		let deferred = false
		for (;;) {
			try {
				const waiting = work()
				if (signal?.aborted) abort()
				reply = await waiting
				break
			} catch (error) {
				// Releasing an accepted lease is idempotent cleanup. A disconnected
				// owner must not discard a tool result already held by its caller.
				if (op === "release" && error instanceof GoTransportError) {
					if (!deferred) console.warn("MCP lease release is pending; waiting for owner recovery.")
					deferred = true
					await new Promise((resolve) => setTimeout(resolve, 3000))
					continue
				}
				// A transport failure during a call has an uncertain external outcome.
				if (op === "call" && error instanceof GoTransportError)
					throw Object.assign(
						new Error(
							"MCP owner was interrupted. The tool may have run; its outcome is unknown. Check its outcome before repeating it.",
							{ cause: error },
						),
						{ outcomeUnknown: true },
					)
				if (["call", "search"].includes(op) || !(error instanceof GoTransportError && error.recoverable))
					throw error
				reply = await work()
				break
			}
		}
		return receive(reply)
	} finally {
		signal?.removeEventListener("abort", abort)
	}
}
