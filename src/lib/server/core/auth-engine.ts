import { join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import { appRoot } from "./app-root.ts"
import { createGoQuery, GoTransportError } from "./go-engine.ts"
import { CLARA_DIR } from "./paths.ts"
import runtime from "./runtime-config.ts"
import { sanitizeUserId } from "./user-id.ts"

export const authQuery = createGoQuery(
	() => join(appRoot(), ".bin", "auth"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
interface Plan {
	sharedRoot: string
	record: string
	before: string | null
	after: string
	result: unknown
}
interface OwnerState {
	directory?: { path: string; id: string }
	securityKnown?: boolean
	profilesKnown?: boolean
}
const owners = new Map<string, OwnerState>()
function ownerKey(input: Record<string, unknown>) {
	return resolve((input.sharedRoot as string) ?? join(input.root as string, "shared"))
}
interface Reply<T> {
	state?: OwnerState
	result: T
	plan?: Plan
	error?: string
	errno?: number
	retryable?: boolean
	pending?: boolean
	warnings?: string[]
	confirm?: boolean
}
interface Context {
	root?: string
	sharedRoot?: string
	usersRoot?: string
}
interface Pending {
	input: Record<string, unknown>
	timer?: ReturnType<typeof setTimeout>
	error?: Error
}
const pending = new Map<string, Pending>()

function error(reply: Reply<unknown>): Error {
	return Object.assign(new Error(reply.error), {
		code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
		errno: reply.errno,
		retryable: reply.retryable,
	})
}
function report(reply: Reply<unknown>, input: Record<string, unknown>) {
	if (reply.state) {
		const key = ownerKey(input),
			previous = owners.get(key)
		owners.set(key, {
			directory: previous?.directory ?? reply.state.directory,
			securityKnown: previous?.securityKnown === true || reply.state.securityKnown === true,
			profilesKnown: previous?.profilesKnown === true || reply.state.profilesKnown === true,
		})
	}
	if (reply.confirm) {
		const { root, sharedRoot, usersRoot, defaultUser } = input
		const key = JSON.stringify([resolve((sharedRoot as string) ?? join(root as string, "shared")), "confirm"])
		let entry = pending.get(key)
		if (!entry) {
			entry = {
				input: { root, sharedRoot, usersRoot, defaultUser, state: owners.get(ownerKey(input)), op: "confirm" },
			}
			pending.set(key, entry)
		}
		retry(key, entry)
	}
	for (const warning of reply.warnings ?? []) console.warn(warning)
}
function finish(key: string, entry: Pending, reply: Reply<unknown>): boolean {
	if (pending.get(key) !== entry) return true
	report(reply, entry.input)
	entry.input.state = owners.get(ownerKey(entry.input))
	if (!reply.error) {
		if (entry.timer) clearTimeout(entry.timer)
		pending.delete(key)
		return true
	}
	if (!reply.retryable) {
		entry.error = error(reply)
		console.warn("Authentication update retained; repair the reported state before retrying.", entry.error)
	} else entry.error = undefined
	return false
}
function retry(key: string, entry: Pending): void {
	if (entry.timer || entry.error) return
	entry.timer = setTimeout(() => {
		entry.timer = undefined
		void authQuery.async<Reply<unknown>>(entry.input).then(
			(reply) => {
				if (!finish(key, entry, reply)) retry(key, entry)
			},
			(cause) => {
				if (!(cause instanceof GoTransportError && cause.recoverable)) entry.error = cause as Error
				retry(key, entry)
			},
		)
	}, 250)
	entry.timer.unref()
}
function request(op: string, args: Record<string, unknown>, context: Context) {
	const root = context.root ?? CLARA_DIR
	return {
		root,
		state: owners.get(resolve(context.sharedRoot ?? join(root, "shared"))),
		defaultUser: sanitizeUserId(runtime.server.defaultUserId),
		...context,
		...args,
		op,
		now: Date.now(),
	}
}
export function authCall<T>(op: string, args: Record<string, unknown> = {}, context: Context = {}): T {
	const input = request(op, args, context)
	let reply = authQuery<Reply<T>>(input)
	report(reply, input)
	if (reply.error) throw error(reply)
	if (!reply.plan) return reply.result
	const key = JSON.stringify([reply.plan.sharedRoot, reply.plan.record])
	const previous = pending.get(key)
	if (previous) {
		const applied = authQuery<Reply<unknown>>(previous.input)
		if (!finish(key, previous, applied)) throw error(applied)
		// Recompute the domain operation after the retained predecessor is applied.
		reply = authQuery<Reply<T>>(input)
		report(reply, input)
		if (reply.error) throw error(reply)
		if (!reply.plan) return reply.result
	}
	const plan = reply.plan
	const entry: Pending = { input: request("publish", { plan }, context) }
	pending.set(key, entry)
	let published: Reply<T>
	try {
		published = authQuery<Reply<T>>(entry.input)
	} catch (cause) {
		if (cause instanceof GoTransportError && cause.recoverable) retry(key, entry)
		else entry.error = cause as Error
		throw cause
	}
	if (finish(key, entry, published)) return published.result
	retry(key, entry)
	if (published.pending) {
		console.warn("Authentication update was applied; retrying its final directory flush.")
		return published.result
	}
	throw error(published)
}
