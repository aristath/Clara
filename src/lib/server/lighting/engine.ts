import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import { appRoot } from "../core/app-root.ts"
import { CLARA_DIR } from "../core/paths.ts"
import { createGoQuery, GoTransportError } from "../core/go-engine.ts"
import { encodeGoValues, decodeGoValues } from "../core/go-values.ts"

interface DirectoryState {
	path: string
	target: string
	known: boolean
	files?: string[]
	directory?: { path: string; id: string }
}
interface Plan {
	id: string
	order: number
}
interface Reply<T> {
	result: T
	error?: string
	retryable?: boolean
	published?: boolean
	accepted?: boolean
	state?: DirectoryState
	controller?: { order: number; id: string | null }
}
interface Compiled {
	action: "play" | "status" | "stop"
	kind: string
	controls?: { type: string; colors: string[]; rate: number }
}
export interface Playback extends Record<string, unknown> {
	connected?: boolean
	playing: boolean
	animation: Record<string, unknown> | null
	last_error: string | null
}
export interface LightingStatus extends Playback {
	connected: boolean
}
export interface AnimationDefinition {
	name: string
	description: string
	repeat: number
	steps: { colors: string[]; fade_ms: number; hold_ms: number; easing: string }[]
	source?: "builtin" | "saved"
}

/** Core retains accepted operation identities; Go owns their complete execution. */
export class LightingEngine {
	private query = createGoQuery(
		() => join(appRoot(), ".bin/lighting"),
		() => join(appRoot(), "scripts/go-store-worker.mjs"),
	)
	private state?: DirectoryState
	private plan?: Plan
	private order = 0
	private queue: Promise<unknown> = Promise.resolve()
	private compilation: Promise<unknown> = Promise.resolve()
	private startup = new AbortController()
	private observer?: AbortController
	private observers = new Set<Promise<void>>()
	private closing = false
	private used = false
	private readonly directory: string
	constructor(private readonly options: { directory?: string; address?: string } = {}) {
		this.directory = resolve(options.directory ?? join(CLARA_DIR, "lighting/animations"))
	}
	private async send<T>(
		op: string,
		args: Record<string, unknown> = {},
		signal?: AbortSignal,
		recoverPublication = false,
	): Promise<T> {
		const retained = encodeGoValues(
			structuredClone({ op, ...args, directory: this.directory, address: this.options.address }),
		)
		let interrupted = false
		for (;;) {
			signal?.throwIfAborted()
			this.used = true
			const requestId = randomUUID()
			const abort = () => {
				void this.query.async({ op: "cancel", requestId }).catch(() => undefined)
			}
			try {
				const pending = this.query.async<Reply<T>>({ ...retained, state: this.state, requestId })
				signal?.addEventListener("abort", abort, { once: true })
				if (signal?.aborted) abort()
				const reply = decodeGoValues(await pending)
				if (reply.state) {
					const previous = this.state
					this.state = {
						...reply.state,
						known: previous?.known === true || reply.state.known,
						files: [...new Set([...(previous?.files ?? []), ...(reply.state.files ?? [])])],
						directory:
							previous?.directory &&
							previous.directory.path.length >= (reply.state.directory?.path.length ?? 0)
								? previous.directory
								: reply.state.directory,
					}
				}
				if (reply.controller?.order === this.order && reply.controller.id === null) this.plan = undefined
				if (!reply.accepted) signal?.throwIfAborted()
				if (!reply.error) return reply.result
				if (!(recoverPublication && (interrupted || reply.published) && reply.retryable))
					throw new Error(reply.error)
				if (!interrupted && reply.published)
					console.warn("Saved LED animation applied; retrying durability confirmation.")
				interrupted = true
			} catch (error) {
				signal?.throwIfAborted()
				if (error instanceof GoTransportError && error.recoverable) interrupted = true
				else throw error
			} finally {
				signal?.removeEventListener("abort", abort)
			}
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	}
	private watch(plan: Plan) {
		const controller = new AbortController()
		this.observer = controller
		const watching = this.send("wait", { plan }, controller.signal)
			.then(() => undefined)
			.catch((error: unknown) => {
				if (!controller.signal.aborted && !this.closing) console.warn("LED playback monitoring stopped:", error)
			})
			.finally(() => {
				this.observers.delete(watching)
			})
		this.observers.add(watching)
	}
	private serial<T>(work: () => Promise<T>): Promise<T> {
		const result = this.queue.catch(() => undefined).then(work)
		this.queue = result
		return result
	}
	private forget() {
		this.observer?.abort()
		this.plan = undefined
	}
	private async execute(compiled: Compiled, signal: AbortSignal): Promise<Playback | LightingStatus> {
		signal.throwIfAborted()
		this.order++
		this.forget()
		const commandId = randomUUID()
		try {
			const plan = await this.send<Plan>("prepare", { compiled, commandId, order: this.order }, signal)
			this.plan = plan
			const playback = await this.send<Playback>("play", { plan }, signal, true)
			if (this.plan?.id === plan.id) this.watch(plan)
			return playback
		} catch (error) {
			await this.send("discard", { commandId }).catch(() => undefined)
			throw error
		}
	}
	private async command(mode: string, value: unknown, signal?: AbortSignal) {
		if (this.closing) throw new Error("LED controller is shutting down")
		const activeSignal = signal ? AbortSignal.any([signal, this.startup.signal]) : this.startup.signal
		const input = structuredClone({ mode, value })
		// Preserve invocation order without putting read-only SDK requests behind
		// a pending physical mutation. Only validation uses this short queue.
		const pending = this.compilation
			.catch(() => undefined)
			.then(() => this.send<Compiled>("compile", input, activeSignal))
		this.compilation = pending
		const compiled = await pending
		if (compiled.action === "status")
			return { state: await this.send<LightingStatus>("status", { resume: this.plan }, signal), compiled }
		if (compiled.action === "stop") return { state: await this.stopPlayback(), compiled }
		return this.serial(async () => {
			if (this.closing) throw new Error("LED controller is shutting down")
			activeSignal.throwIfAborted()
			return { state: await this.execute(compiled, activeSignal), compiled }
		})
	}

	async control(value: unknown, signal?: AbortSignal) {
		const result = await this.command("control", value, signal)
		return { state: result.state, kind: result.compiled.kind, controls: result.compiled.controls }
	}
	async set(value: unknown, signal?: AbortSignal) {
		return (await this.command("set", value, signal)).state
	}
	async playNamed(value: unknown, signal?: AbortSignal) {
		return (await this.command("named", value, signal)).state
	}
	async status(): Promise<LightingStatus> {
		return this.send("status", { resume: this.plan })
	}
	stop(): Promise<Playback> {
		this.startup.abort()
		this.startup = new AbortController()
		return this.stopPlayback()
	}
	private stopPlayback(): Promise<Playback> {
		return this.serial(async () => {
			if (this.closing) throw new Error("LED controller is shutting down")
			this.order++
			this.observer?.abort()
			this.plan = undefined
			return this.send("stop", { order: this.order })
		})
	}
	list(): Promise<{
		animations: AnimationDefinition[]
		diagnostics: { file: string; name: string; error: string }[]
	}> {
		return this.send("list")
	}
	get(name: string): Promise<AnimationDefinition> {
		return this.send("get", { name })
	}
	async save(value: unknown, signal?: AbortSignal): Promise<AnimationDefinition> {
		const plan = await this.send("prepare-save", { value }, signal)
		return this.send("publish", { plan }, undefined, true)
	}
	async shutdown(): Promise<void> {
		this.closing = true
		this.startup.abort()
		this.observer?.abort()
		this.plan = undefined
		if (this.used) await this.serial(() => this.send("shutdown"))
		await Promise.all(this.observers)
	}
}
export const lightingController = new LightingEngine()
