import { join } from "node:path"
import { appRoot } from "../core/app-root.ts"
import { createGoQuery, GoTransportError } from "../core/go-engine.ts"
import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"

export const contextQuery = createGoQuery(
	() => join(appRoot(), ".bin", "chat-context"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)

/** Reconnect after worker loss without repeating model or tool calls. */
export function contextCall<T>(op: string, args: unknown[] = []): T {
	const request = encodeGoValues({ op, args })
	const calculate = () => {
		const reply = decodeGoValues(contextQuery<{ result: T; error?: string }>(request))
		if (reply.error !== undefined) throw new Error(reply.error)
		return reply.result
	}
	try {
		return calculate()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		// A synchronous caller must release Core if the replacement also fails.
		// Keep that failure recoverable; source chats and completed actions remain owned by their stores.
		return calculate()
	}
}
