import { resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { getSystemErrorName } from "node:util"
import { identityQuery } from "../core/identity-engine.ts"
import { GoTransportError } from "../core/go-engine.ts"
import { encodeGoValues } from "../core/go-values.ts"
import { USERS_DIR } from "../core/paths.ts"
import { currentUserId, DEFAULT_USER_ID } from "../core/users.ts"

interface Reply<T> {
	result: T
	error?: string
	errno?: number
	retryable?: boolean
	syntax?: string
	dates?: string[]
	range?: boolean
}
function result<T>(reply: Reply<T>): T {
	if (reply.syntax !== undefined) JSON.parse(reply.syntax)
	if (reply.error !== undefined) {
		if (reply.range) throw new RangeError(reply.error)
		throw Object.assign(new Error(reply.error), {
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
			errno: reply.errno,
			retryable: reply.retryable,
		})
	}
	return reply.result
}
function request(op: string, args: Record<string, unknown>) {
	if (typeof args.directory === "string") args = { ...args, directory: resolve(args.directory) }
	return {
		...args,
		domain: "presence",
		op,
		usersRoot: USERS_DIR,
		user: currentUserId(),
		defaultUser: DEFAULT_USER_ID,
	}
}
function recoverable(error: unknown): boolean {
	return (
		(error instanceof GoTransportError && error.recoverable) ||
		(error instanceof Error && !!(error as { retryable?: boolean }).retryable)
	)
}
function resolveDates(reply: Reply<unknown>, input: Record<string, unknown>): boolean {
	if (!reply.dates) return false
	const previous = input.dates as Record<string, { at: number; order: number }> | undefined
	const values = [...new Set([...Object.keys(previous ?? {}), ...reply.dates])].sort((a, b) => a.localeCompare(b))
	let order = 0
	input.dates = Object.fromEntries(
		values.map((value, i) => {
			if (i && values[i - 1].localeCompare(value) !== 0) order++
			return [value, { at: previous?.[value]?.at ?? Date.parse(value), order }]
		}),
	)
	return true
}

export function presenceQuery<T>(op: string, args: Record<string, unknown> = {}): T {
	const input: Record<string, unknown> = request(op, args)
	let retried = false
	for (;;) {
		try {
			const reply = identityQuery<Reply<T>>(encodeGoValues(input))
			if (resolveDates(reply, input)) continue
			return result(reply)
		} catch (error) {
			if (retried || !recoverable(error)) throw error
			retried = true
			input.recovering = true
		}
	}
}
export async function presenceQueryAsync<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
	const input: Record<string, unknown> = request(op, args)
	let reported = false
	for (;;) {
		try {
			const reply = await identityQuery.async<Reply<T>>(encodeGoValues(input))
			if (resolveDates(reply, input)) continue
			return result(reply)
		} catch (error) {
			if (!recoverable(error)) throw error
			if (!reported) console.warn(`Presence ${op} pending; retrying.`, error)
			reported = true
			input.recovering = true
			await sleep(250)
		}
	}
}
