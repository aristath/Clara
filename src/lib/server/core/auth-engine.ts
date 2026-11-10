import { join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import { appRoot } from "./app-root.ts"
import { createGoQuery } from "./go-engine.ts"
import { CLARA_DIR } from "./paths.ts"
import { executionEffect } from "./execution-client.ts"

interface OwnerState {
	directory?: { path: string; id: string }
	securityKnown?: boolean
	profilesKnown?: boolean
}
interface Context {
	root?: string
	sharedRoot?: string
	usersRoot?: string
}
interface Reply<T> {
	result: T
	state?: OwnerState
	error?: string
	status?: number
	errno?: number
	retryable?: boolean
}

function key(context: Context = {}) {
	return resolve(context.sharedRoot ?? join(context.root ?? CLARA_DIR, "shared"))
}
function authenticationObservation(context: Context, state?: OwnerState): OwnerState | undefined {
	return executionEffect<OwnerState | null>("authObservations", { scope: key(context), state }) ?? undefined
}
export function authenticationOwnerAddress() {
	return { socketPath: join(CLARA_DIR, "core.sock"), path: "/_clara/auth" }
}

export const authQuery = createGoQuery(
	() => JSON.stringify(authenticationOwnerAddress()),
	() => join(appRoot(), "scripts/core-owner-client.mjs"),
)
export function authCall<T>(op: string, args: Record<string, unknown> = {}, context: Context = {}): T {
	const reply = authQuery<Reply<T>>({
		root: context.root ?? CLARA_DIR,
		...context,
		...args,
		state: authenticationObservation(context),
		op,
		now: Date.now(),
	})
	if (reply.state) authenticationObservation(context, reply.state)
	if (reply.error)
		throw Object.assign(new Error(reply.error), {
			...(reply.status === undefined ? {} : { status: reply.status, body: { message: reply.error } }),
			code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
			errno: reply.errno,
			retryable: reply.retryable,
		})
	return reply.result
}
export function mobileAuthCall<T>(
	command: string,
	input: Record<string, unknown> = {},
	at = Date.now(),
	context: Context = {},
): T {
	return authCall<{ value: T }>("mobile", { command, input, at }, context).value
}
