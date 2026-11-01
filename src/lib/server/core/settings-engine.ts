import { join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import { appRoot } from "./app-root.ts"
import { createGoQuery, GoTransportError } from "./go-engine.ts"
import { encodeGoValues, decodeGoValues, type SpecialNumber } from "./go-values.ts"
import { CLARA_DIR } from "./paths.ts"
import { userSettingsPath } from "./users.ts"
import { defaultWorkspace } from "./workspace.ts"
interface State {
	path: string
	target: string
	known: boolean
	directory?: { path: string; id: string }
}
interface Plan {
	kind: "device" | "user"
	state: State
	before: string | null
	after: string
	result: unknown
}
interface Reply<T> {
	result: T
	plan?: Plan
	error?: string
	errno?: number
	published?: boolean
	retryable?: boolean
	states?: State[]
	numbers?: SpecialNumber[]
}
export const settingsQuery = createGoQuery(
	() => join(appRoot(), ".bin", "settings"),
	() => join(appRoot(), "scripts", "go-store-worker.mjs"),
)
const states = new Map<string, State>()
const pendingWrites = new Map<string, Promise<unknown>>()
export class SettingsPublishedError extends Error {
	readonly #result: unknown
	constructor(result: unknown) {
		super("Settings were applied, but saving did not finish. Please retry saving.")
		this.#result = result
	}
	get result(): unknown {
		return this.#result
	}
}
function remember(reply: Reply<unknown>) {
	for (const state of reply.states ?? []) {
		const previous = states.get(state.path)
		states.set(state.path, {
			...state,
			known: previous?.known === true || state.known,
			directory:
				previous?.directory && previous.directory.path.length >= (state.directory?.path.length ?? 0)
					? previous.directory
					: state.directory,
		})
	}
}
function request(op: string, args: Record<string, unknown> = {}) {
	const needsUser = ["load", "load-user", "save-user", "validate-user"].includes(op)
	const input = {
		devicePath: join(CLARA_DIR, "shared", "settings.json"),
		userPath: needsUser ? userSettingsPath() : "",
		workspace: needsUser ? defaultWorkspace() : "",
		...args,
		op,
	}
	input.devicePath = resolve(input.devicePath)
	if (input.userPath) input.userPath = resolve(input.userPath)
	return { ...input, states: [states.get(input.devicePath), states.get(input.userPath)].filter(Boolean) }
}
function failure(reply: Reply<unknown>): Error {
	return Object.assign(new Error(reply.error), {
		code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
		errno: reply.errno,
		retryable: reply.retryable,
	})
}
function read<T>(reply: Reply<T>): Reply<T> {
	decodeGoValues(reply)
	remember(reply)
	return reply
}
function confirm(input: Record<string, unknown>, plan: Plan) {
	void (async () => {
		for (;;) {
			try {
				const reply = read(
					await settingsQuery.async<Reply<unknown>>(
						encodeGoValues({ ...input, op: "confirm", kind: plan.kind, states: [plan.state] }),
					),
				)
				if (!reply.error) return
				if (!reply.retryable) throw failure(reply)
			} catch (error) {
				if (
					!(error instanceof GoTransportError && error.recoverable) &&
					!(error as { retryable?: boolean }).retryable
				)
					throw error
			}
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	})().catch(() => console.warn("Settings were applied; durability confirmation needs repair."))
}
async function publish<T>(input: Record<string, unknown>, plan: Plan): Promise<T> {
	let interrupted = false
	for (;;) {
		try {
			const reply = read(await settingsQuery.async<Reply<T>>(encodeGoValues({ ...input, op: "publish", plan })))
			if (!reply.error) return reply.result
			if (reply.published) {
				confirm(input, plan)
				throw new SettingsPublishedError(reply.result)
			}
			if (!interrupted || !reply.retryable) throw failure(reply)
		} catch (error) {
			if (error instanceof GoTransportError && error.recoverable) interrupted = true
			else if (!interrupted || !(error as { retryable?: boolean }).retryable) throw error
		}
		await new Promise((resolve) => setTimeout(resolve, 250))
	}
}
export function settingsCall<T>(op: string, args: Record<string, unknown> = {}): T {
	const input = request(op, args)
	const reply = read(settingsQuery<Reply<T>>(encodeGoValues(input)))
	if (reply.error) throw failure(reply)
	if (!reply.plan) return reply.result
	const plan = reply.plan
	if (pendingWrites.has(plan.state.path))
		throw new Error("A settings save is recovering; retry once it has completed.")
	try {
		const saved = read(settingsQuery<Reply<T>>(encodeGoValues({ ...input, op: "publish", plan })))
		if (saved.error) {
			if (saved.published) {
				confirm(input, plan)
				throw new SettingsPublishedError(saved.result)
			}
			throw failure(saved)
		}
		return saved.result
	} catch (error) {
		if (error instanceof GoTransportError && error.recoverable) {
			const completion = publish(input, plan)
			pendingWrites.set(plan.state.path, completion)
			void completion
				.catch(() => console.warn("Settings save retained; restore its original storage and retry."))
				.finally(() => {
					if (pendingWrites.get(plan.state.path) === completion) pendingWrites.delete(plan.state.path)
				})
		}
		throw error
	}
}
export function settingsMutation<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
	const input = request(op, args)
	const snapshot = encodeGoValues(input)
	decodeGoValues(snapshot)
	const retained: Record<string, unknown> = { ...snapshot }
	delete retained.numbers
	const key = op === "save-user" ? input.userPath : input.devicePath
	const completion = (pendingWrites.get(key) ?? Promise.resolve())
		.catch(() => undefined)
		.then(() =>
			mutate<T>({
				...retained,
				states: [states.get(input.devicePath), states.get(input.userPath)].filter(Boolean),
			}),
		)
	pendingWrites.set(key, completion)
	return completion.finally(() => {
		if (pendingWrites.get(key) === completion) pendingWrites.delete(key)
	})
}
async function mutate<T>(input: Record<string, unknown>): Promise<T> {
	const encoded = encodeGoValues(input)
	let reply: Reply<T>
	for (;;) {
		try {
			reply = read(await settingsQuery.async<Reply<T>>(encoded))
			break
		} catch (error) {
			if (!(error instanceof GoTransportError && error.recoverable)) throw error
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	}
	if (reply.error) throw failure(reply)
	return reply.plan ? publish<T>(input, reply.plan) : reply.result
}

export async function settingsRead<T>(op: "load" | "load-user"): Promise<T> {
	const reply = read(await settingsQuery.async<Reply<T>>(encodeGoValues(request(op))))
	if (reply.error) throw failure(reply)
	return reply.result
}
