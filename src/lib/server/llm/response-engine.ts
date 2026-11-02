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
