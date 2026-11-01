import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"
import { CLARA_DIR } from "../core/paths"
import { join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import { appRoot } from "../core/app-root.ts"
import { createGoQuery, GoTransportError } from "../core/go-engine.ts"

export const shortcodeQuery = createGoQuery(
	() => join(appRoot(), ".bin", "shortcodes"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
interface Reply<T> {
	result: T
	error?: string
	errno?: number
	published?: boolean
	retryable?: boolean
}
function result<T>(reply: Reply<T>): T {
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), {
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
			errno: reply.errno,
			published: reply.published,
			retryable: reply.retryable,
		})
	return reply.result
}
export function shortcodeCall<T>(op: string, args: unknown[] = [], context: Record<string, unknown> = {}): T {
	return result(decodeGoValues(shortcodeQuery<Reply<T>>(encodeGoValues({ ...context, op, args }))))
}
export function isShortcodeRecoverable(error: unknown): boolean {
	const failure = error as { published?: boolean; retryable?: boolean } | null | undefined
	return (
		(error instanceof GoTransportError && error.recoverable) ||
		failure?.published === true ||
		failure?.retryable === true
	)
}
export async function shortcodeRequest<T>(request: Record<string, unknown>): Promise<T> {
	let reported = false
	for (;;) {
		try {
			return result(decodeGoValues(await shortcodeQuery.async<Reply<T>>(encodeGoValues(request))))
		} catch (error) {
			if (!isShortcodeRecoverable(error)) throw error
			if (!reported) console.warn("Shortcode work retained; retrying:", error)
			reported = true
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	}
}
const writes = new Map<string, Promise<unknown>>()
export async function shortcodeMutation<T>(
	directory: string,
	name: string,
	value?: unknown,
	expected?: string,
	remove = false,
): Promise<T> {
	// Retain the caller's values at admission, including while another edit is pending.
	const request = structuredClone({ directory, args: [name, value], ...(expected === undefined ? {} : { expected }) })
	const key = JSON.stringify([resolve(directory), name])
	const pending = (writes.get(key) ?? Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			const plan = await shortcodeRequest<unknown>({ ...request, op: remove ? "prepare-delete" : "prepare-save" })
			return shortcodeRequest<T>({ op: "publish", plan })
		})
	writes.set(key, pending)
	try {
		return await pending
	} finally {
		if (writes.get(key) === pending) writes.delete(key)
	}
}

/** Healthy startup stays synchronous; interrupted installation recovers without
 * preventing unrelated background services from starting. */
export function installShortcodes(kind: string, durationUsage = ""): void {
	const request = {
		op: "install",
		directory: join(CLARA_DIR, "shortcodes"),
		bundled: join(appRoot(), "data", "shortcodes"),
		args: [kind, durationUsage],
	}
	try {
		result(decodeGoValues(shortcodeQuery<Reply<unknown>>(encodeGoValues(request))))
	} catch (error) {
		if (!isShortcodeRecoverable(error)) {
			console.warn("Shortcode installation needs attention:", error)
			return
		}
		void shortcodeRequest(request).catch((error) => console.warn("Shortcode installation needs attention:", error))
	}
}
