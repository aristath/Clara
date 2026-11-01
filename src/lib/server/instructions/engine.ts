import { join } from "node:path"
import { getSystemErrorName } from "node:util"
import { appRoot } from "../core/app-root.ts"
import { OVERLAY_DIR } from "../core/overlay.ts"
import { createGoQuery, GoTransportError } from "../core/go-engine.ts"

export const instructionsQuery = createGoQuery(
	() => join(appRoot(), ".bin", "instructions"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
interface Reply<T> {
	result: T
	error?: string
	errno?: number
	retryable?: boolean
	published?: boolean
	inputError?: boolean
}
function request(op: string, args: Record<string, unknown>) {
	return { ...args, op, coreRoot: join(appRoot(), "data"), overlayRoot: OVERLAY_DIR, now: Date.now() }
}
function result<T>(reply: Reply<T>): T {
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), {
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
			errno: reply.errno,
			retryable: reply.retryable,
			published: reply.published,
			...(reply.inputError ? { status: 400, body: { message: reply.error } } : {}),
		})
	return reply.result
}
export function instructionsCall<T>(op: string, args: Record<string, unknown> = {}): T {
	return result(instructionsQuery<Reply<T>>(request(op, args)))
}
async function recover<T>(input: Record<string, unknown>): Promise<T> {
	let reported = false
	for (;;) {
		try {
			return result(await instructionsQuery.async<Reply<T>>(input))
		} catch (error) {
			const failure = error as { retryable?: boolean; published?: boolean }
			if (!(error instanceof GoTransportError && error.recoverable) && !failure.retryable && !failure.published)
				throw error
			if (!reported) console.warn("Instruction operation pending; retrying:", error)
			reported = true
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	}
}
export function instructionsRead<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
	return recover(request(op, args))
}
const writes = new Map<string, Promise<unknown>>()
export async function instructionsWrite<T>(op: string, id: string, args: Record<string, unknown> = {}): Promise<T> {
	id = instructionsCall<string>("sanitize-id", { id })
	const input = request(op, { ...args, id })
	const key = JSON.stringify([input.coreRoot, input.overlayRoot, id])
	const pending = (writes.get(key) ?? Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			const storage = await recover<unknown>(request("prepare-write", {}))
			return recover<T>({ ...input, storage })
		})
	writes.set(key, pending)
	try {
		return await pending
	} finally {
		if (writes.get(key) === pending) writes.delete(key)
	}
}
