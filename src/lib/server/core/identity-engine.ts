import { join } from "node:path"
import { getSystemErrorName } from "node:util"
import { SoulValidationError, validateSoulDefinition } from "@clara/shared"
import { appRoot } from "./app-root.ts"
import { createGoQuery, GoTransportError } from "./go-engine.ts"
import { USERS_DIR } from "./paths.ts"
import { currentUserId, DEFAULT_USER_ID } from "./users.ts"

export class IdentityConflictError extends Error {
	readonly status = 409
	readonly body: { message: string }
	constructor() {
		super(
			"Identity changed since this edit started. Your draft is retained; reload the current identity before saving again.",
		)
		this.body = { message: this.message }
	}
}
export const identityQuery = createGoQuery(
	() => join(appRoot(), ".bin", "identity"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
interface Reply<T> {
	result: T
	warnings?: string[]
	error?: string
	code?: string
	errno?: number
	published?: boolean
	retryable?: boolean
}
// The browser and proposal helpers use the same established module ordering.
function canonical<T>(value: T): T {
	if (Array.isArray(value)) value.forEach(canonical)
	else if (value && typeof value === "object") {
		const record = value as { soulDefinition?: unknown }
		if (record.soulDefinition) record.soulDefinition = validateSoulDefinition(record.soulDefinition)
	}
	return value
}
function result<T>(reply: Reply<T>): T {
	for (const warning of reply.warnings ?? []) console.warn(warning)
	if (reply.error !== undefined) {
		if (reply.code === "IDENTITY_CONFLICT") throw new IdentityConflictError()
		if (reply.code === "SOUL_VALIDATION") throw new SoulValidationError(reply.error)
		throw Object.assign(new Error(reply.error), {
			code: reply.errno === undefined ? reply.code : getSystemErrorName(reply.errno),
			errno: reply.errno,
			published: reply.published,
			retryable: reply.retryable,
			...(reply.code === "IDENTITY_INPUT" ? { status: 400, body: { message: reply.error } } : {}),
		})
	}
	return canonical(reply.result)
}
function request(op: string, args: Record<string, unknown>, user: string, usersRoot = USERS_DIR) {
	return { ...args, op, usersRoot, user, defaultUser: DEFAULT_USER_ID, now: Date.now() }
}
export function identityCall<T>(
	op: string,
	args: Record<string, unknown> = {},
	user = currentUserId(),
	usersRoot = USERS_DIR,
): T {
	// Reads/pure queries make one attempt. Their existing callers isolate an
	// unavailable identity; recovery must never loop on Core's main thread.
	return result(identityQuery<Reply<T>>(request(op, args, user, usersRoot)))
}
async function recover<T>(
	op: string,
	args: Record<string, unknown>,
	user: string,
	onDeferred?: () => void,
): Promise<T> {
	const input = request(op, args, user)
	let reported = false
	for (;;) {
		try {
			return result(await identityQuery.async<Reply<T>>(input))
		} catch (error) {
			const publication = error as { published?: boolean; retryable?: boolean }
			if (
				!(error instanceof GoTransportError && error.recoverable) &&
				!publication.published &&
				!publication.retryable
			)
				throw error
			if (!reported) {
				console.warn(`Identity ${op} pending; retrying.`, error)
				onDeferred?.()
			}
			reported = true
			Object.assign(input, { recovering: true })
			// Retain the same prepared revision and let unrelated Core work run.
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	}
}
const writes = new Map<string, { completion: Promise<unknown>; recovery: Promise<void> }>()

export async function identityMutations<T>(
	mutations: readonly { action: string; args: Record<string, unknown> }[],
	user = currentUserId(),
	onDeferred?: () => void,
): Promise<T[]> {
	// Go supplies ownership, including Clara's shared main-profile SOUL. Keep
	// each edit (including both documents in an editor save) together in Core.
	let markRecovery!: () => void
	const recovery = new Promise<void>((resolve) => (markRecovery = resolve))
	const deferred = () => {
		markRecovery()
		onDeferred?.()
	}
	const owner = await recover<string>("owner", { target: "soul" }, user, deferred)
	const previous = writes.get(owner)
	// Queued initialization may yield to login only when earlier work is
	// recovering. Healthy queued writes still complete before the seed runs.
	void previous?.recovery.then(deferred)
	const pending = (previous?.completion ?? Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			const plans = []
			for (const { action, args } of mutations)
				plans.push(await recover<unknown>("prepare", { ...args, action }, user, deferred))
			const saved: T[] = []
			for (const plan of plans) saved.push(await recover<T>("publish", { plan }, user, deferred))
			return saved
		})
	const entry = { completion: pending, recovery }
	writes.set(owner, entry)
	try {
		return await pending
	} finally {
		if (writes.get(owner) === entry) writes.delete(owner)
	}
}
export async function identityMutation<T>(
	action: string,
	args: Record<string, unknown>,
	user = currentUserId(),
	onDeferred?: () => void,
): Promise<T> {
	return (await identityMutations<T>([{ action, args }], user, onDeferred))[0]
}
