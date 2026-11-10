import { randomUUID } from "node:crypto"
import { GoTransportError } from "../core/go-engine"
import { executionEffect, executionEffectAsync } from "../core/execution-client"

interface State {
	generations: { id: string }[]
}
export const mcpGenerationIds = () =>
	new Set(executionEffect<Reply<null>>("mcp", { op: "state" }).state.generations.map((g) => g.id))
interface Reply<T> {
	value: T
	state: State
	error?: string
	reason?: string
	timeout?: boolean
	outcomeUnknown?: boolean
}
function receive<T>(reply: Reply<T>): T {
	if (reply.error)
		throw Object.assign(new Error(reply.error), {
			reason: reply.reason,
			timeout: reply.timeout,
			outcomeUnknown: reply.outcomeUnknown,
		})
	return reply.value
}
/** Retry idempotent controls against the same retained owner. */
export function mcpQuery<T>(op: string, fields: Record<string, unknown> = {}): T {
	try {
		return receive(executionEffect<Reply<T>>("mcp", { op, ...fields }))
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return receive(executionEffect<Reply<T>>("mcp", { op, ...fields }))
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
		const work = () => executionEffectAsync<Reply<T>>("mcp", { op, ...fields, requestId })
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
