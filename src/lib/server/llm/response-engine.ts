import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { appRoot } from "../core/app-root.ts"
import { createGoQuery, GoTransportError } from "../core/go-engine.ts"
import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"

const responseQuery = createGoQuery(
	() => join(appRoot(), ".bin", "llm-response"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
export function responseCall<T>(op: string, args: unknown[] = []): T {
	const encoded = encodeGoValues({ op, args })
	const calculate = () => {
		const reply = decodeGoValues(responseQuery<{ result: T; error?: string }>(encoded))
		if (reply.error !== undefined) throw new Error(reply.error)
		return reply.result
	}
	try {
		return calculate()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		return calculate()
	}
}

/** Metadata reads share the native cache and cancel their admitted HTTP work. */
export async function responseMetadata<T>(op: string, input: unknown, signal?: AbortSignal): Promise<T> {
	const requestId = randomUUID()
	const abort = () => {
		void responseQuery.async({ op: "metadata-cancel", requestId }).catch(() => undefined)
	}
	const calculate = async () => {
		const pending = responseQuery.async<{ result: T; error?: string }>({ op, args: [input], requestId })
		if (signal?.aborted) abort()
		const reply = await pending
		if (reply.error !== undefined) throw new Error(reply.error)
		return reply.result
	}
	signal?.addEventListener("abort", abort, { once: true })
	try {
		try {
			return await calculate()
		} catch (error) {
			if (!(error instanceof GoTransportError && error.recoverable) || signal?.aborted) throw error
			return await calculate()
		}
	} finally {
		signal?.removeEventListener("abort", abort)
	}
}
