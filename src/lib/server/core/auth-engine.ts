import { join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import { appRoot } from "./app-root.ts"
import { createGoQuery } from "./go-engine.ts"
import { CLARA_DIR } from "./paths.ts"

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

// Opaque consumer observations survive transport replacement. The Go application
// is the only evaluator, publisher and retry owner; this client opens no store.
const observations = new Map<string, OwnerState>()
function key(context: Context = {}) {
	return resolve(context.sharedRoot ?? join(context.root ?? CLARA_DIR, "shared"))
}
export function authenticationObservation(): OwnerState | undefined {
	return observations.get(key())
}
export function retainAuthenticationObservation(state: OwnerState, context: Context = {}): void {
	const previous = observations.get(key(context))
	observations.set(key(context), {
		directory: previous?.directory ?? state.directory,
		securityKnown: previous?.securityKnown === true || state.securityKnown === true,
		profilesKnown: previous?.profilesKnown === true || state.profilesKnown === true,
	})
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
		state: observations.get(key(context)),
		op,
		now: Date.now(),
	})
	if (reply.state) retainAuthenticationObservation(reply.state, context)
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
