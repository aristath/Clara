import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import { appRoot } from "../core/app-root.ts"
import { userDataDir } from "../core/users.ts"
import { createGoQuery, GoTransportError } from "../core/go-engine.ts"
import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"
import { HttpError } from "../http-kit.ts"
interface State {
	path: string
	target: string
	known: boolean
	directory?: { path: string; id: string }
}
interface Reply<T> {
	libraryRoot?: string
	library?: { path: string; id: string }
	result: T
	state?: State
	error?: string
	status?: number
	errno?: number
	retryable?: boolean
	published?: boolean
}
export const soundQuery = createGoQuery(
	() => join(appRoot(), ".bin/sounds"),
	() => join(appRoot(), "scripts/go-store-worker.mjs"),
)
const states = new Map<string, State>()
const libraries = new Map<string, { path: string; id: string }>()
const writes = new Map<string, Promise<unknown>>()
const pure = new Set(["parse", "resolve", "name", "duration", "validate-playback"])
function request(op: string, args: Record<string, unknown> = {}) {
	const userDir = pure.has(op) ? "" : resolve(userDataDir())
	const libraryRoot = join(appRoot(), "data/female-sounds")
	return {
		op,
		...args,
		...(userDir
			? { userDir, libraryRoot, state: states.get(userDir), libraryState: libraries.get(libraryRoot) }
			: {}),
	}
}
function read<T>(reply: Reply<T>): Reply<T> {
	decodeGoValues(reply)
	if (reply.libraryRoot && reply.library && !libraries.has(reply.libraryRoot))
		libraries.set(reply.libraryRoot, reply.library)
	if (reply.state) {
		const key = resolve(reply.state.path, ".."),
			previous = states.get(key)
		states.set(key, {
			...reply.state,
			known: previous?.known === true || reply.state.known,
			directory:
				previous?.directory && previous.directory.path.length >= (reply.state.directory?.path.length ?? 0)
					? previous.directory
					: reply.state.directory,
		})
	}
	return reply
}
function failure(reply: Reply<unknown>): Error {
	const error =
		reply.status === undefined ? new Error(reply.error) : new HttpError(reply.status, { message: reply.error })
	return Object.assign(error, {
		code: reply.errno === undefined ? undefined : getSystemErrorName(reply.errno),
		errno: reply.errno,
		retryable: reply.retryable,
	})
}
export function soundCall<T>(op: string, args: Record<string, unknown> = {}): T {
	const reply = read(soundQuery<Reply<T>>(encodeGoValues(request(op, args))))
	if (reply.error) throw failure(reply)
	return reply.result
}
/** Retain one immutable request through worker loss; canceled work is never retried. */
async function send<T>(input: Record<string, unknown>, signal?: AbortSignal, recoverPublication = false): Promise<T> {
	const retained = encodeGoValues(input)
	let interrupted = input.op === "confirm" || input.op === "discard-performance"
	for (;;) {
		signal?.throwIfAborted()
		const requestId = randomUUID()
		let abort: () => void = () => undefined
		try {
			const pending = soundQuery.async<Reply<T>>({
				...retained,
				...(typeof input.userDir === "string" ? { state: states.get(input.userDir) ?? retained.state } : {}),
				...(typeof input.libraryRoot === "string"
					? { libraryState: libraries.get(input.libraryRoot) ?? retained.libraryState }
					: {}),
				requestId,
			})
			abort = () => {
				void soundQuery.async({ op: "cancel", requestId }).catch(() => undefined)
			}
			signal?.addEventListener("abort", abort, { once: true })
			if (signal?.aborted) abort()
			const reply = read(await pending)
			signal?.throwIfAborted()
			if (!reply.error) return reply.result
			if (reply.published && input.op === "publish") {
				void send(
					{ ...input, op: "confirm", state: (input.plan as { state: State }).state },
					undefined,
					true,
				).catch(() => console.warn("Sound catalog applied; durability confirmation needs repair."))
				throw new SoundCatalogPublishedError(reply.result)
			}
			if (!(recoverPublication && (interrupted || reply.published) && reply.retryable)) throw failure(reply)
			interrupted = true
		} catch (error) {
			signal?.throwIfAborted()
			if (error instanceof GoTransportError && error.recoverable) interrupted = true
			else if (!(recoverPublication && interrupted && (error as { retryable?: boolean }).retryable)) throw error
		} finally {
			signal?.removeEventListener("abort", abort)
		}
		await new Promise((resolve) => setTimeout(resolve, 250))
	}
}
export function soundRequest<T>(op: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
	return send(request(op, args), signal)
}
export class SoundCatalogPublishedError extends Error {
	readonly #catalog: unknown
	constructor(catalog: unknown) {
		super("Sound library was applied, but saving did not finish. Please retry saving.")
		this.#catalog = catalog
	}
	get catalog(): unknown {
		return this.#catalog
	}
}
export function saveCatalog<T>(value: unknown): Promise<T> {
	const input = structuredClone(request("prepare-save", { value }))
	const key = input.userDir!
	const completion = (writes.get(key) ?? Promise.resolve())
		.catch(() => undefined)
		.then(async () => {
			const plan = await send({
				...input,
				state: states.get(key),
				libraryState: libraries.get(input.libraryRoot!),
			})
			return send<T>({ ...input, op: "publish", plan }, undefined, true)
		})
	writes.set(key, completion)
	return completion.finally(() => {
		if (writes.get(key) === completion) writes.delete(key)
	})
}
export async function soundPreparation<T>(
	kind: "render" | "loop",
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<T> {
	const input = structuredClone(request(kind === "render" ? "prepare-render" : "prepare-loop", args))
	const plan = await send(input, signal)
	return send<T>({ ...input, op: kind === "render" ? "render" : "publish-loop", plan }, signal, kind === "loop")
}

export async function withSoundFile(
	sequence: string,
	catalog: unknown,
	includeDisabled: boolean | undefined,
	signal: AbortSignal,
	play: (path: string) => Promise<void>,
): Promise<{ durationSeconds: number; steps: import("@clara/shared").SoundTimelineStep[] }> {
	const input = structuredClone(
		request("prepare-render", { sequence, catalog, includeDisabled, performanceId: randomUUID() }),
	)
	const plan = await send(input, signal)
	try {
		const rendered = await send<{
			path: string
			durationSeconds: number
			steps: import("@clara/shared").SoundTimelineStep[]
		}>({ ...input, op: "render-file", plan }, signal, true)
		signal.throwIfAborted()
		await play(rendered.path)
		return { durationSeconds: rendered.durationSeconds, steps: rendered.steps }
	} finally {
		await send({ ...input, op: "discard-performance", plan }, undefined, true)
	}
}

export async function soundDefault<T>(filename: string): Promise<T> {
	const input = request("prepare-default", { filename })
	const prepared = await send<{ plan?: unknown; result: T }>(input)
	return prepared.plan
		? send<T>({ ...input, op: "publish-loop", plan: prepared.plan }, undefined, true)
		: prepared.result
}
