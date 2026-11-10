import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"
import type { MessagePort } from "node:worker_threads"
import { getSystemErrorName } from "node:util"
import { decodeGoValues, type SpecialNumber } from "./go-values.ts"

/** A disconnected worker can be replaced; a broken executable/script needs repair. */
export class GoTransportError extends Error {
	readonly recoverable: boolean
	constructor(message: string, recoverable = true) {
		super(message)
		this.recoverable = recoverable
	}
}

interface GoReply<T> {
	numbers?: SpecialNumber[]
	value?: T
	error?: string
	name?: string
	code?: string
	errno?: number
	published?: boolean
}

export function decodeGoReply<T>(output: string | GoReply<T>): T {
	const reply = decodeGoValues(typeof output === "string" ? (JSON.parse(output) as GoReply<T>) : output)
	if (reply.error !== undefined) {
		const code = reply.errno === undefined ? reply.code : getSystemErrorName(reply.errno)
		const error = reply.name === "SyntaxError" ? new SyntaxError(reply.error) : new Error(reply.error)
		throw Object.assign(error, { code, errno: reply.errno, published: reply.published })
	}
	return reply.value as T
}

interface Bridge {
	worker: Worker
	port: MessagePort
	errors: MessagePort
	state: Int32Array
	failure?: Error
	pending: Set<(error: Error) => void>
}

// The supervisor carries no document data. It can wake a synchronous caller even
// if the I/O worker throws, exits or is terminated before sending its response.
const supervisor = `
const { Worker, workerData, parentPort } = require("node:worker_threads")
const { port, errors, state, script, executable } = workerData
function fail(error, fatal = true) {
 if (Atomics.compareExchange(state, 1, 0, 1) !== 0) return
 errors.postMessage({ error: error instanceof Error ? error.message : String(error), fatal })
 Atomics.store(state, 0, 1)
 Atomics.notify(state, 0)
}
let worker
try {
 worker = new Worker(script, { workerData: { port, executable }, transferList: [port], execArgv: [] })
 worker.on("error", fail)
 worker.on("exit", code => fail(new Error("Go I/O worker exited (" + code + ")")))
} catch (error) { fail(error) }
errors.unref()
parentPort.on("message", async () => {
 if (worker) await worker.terminate()
 errors.close()
 parentPort.close()
})
`

function connect(executable: string, script: string): Bridge {
	const { port1, port2 } = new MessageChannel()
	const { port1: errors, port2: workerErrors } = new MessageChannel()
	const state = new Int32Array(new SharedArrayBuffer(8))
	const worker = new Worker(supervisor, {
		eval: true,
		execArgv: [],
		workerData: {
			port: port2,
			errors: workerErrors,
			state,
			executable: executable,
			script: script,
		},
		transferList: [port2, workerErrors],
	})
	worker.unref()
	port1.unref()
	errors.unref()
	return { worker, port: port1, errors, state, pending: new Set() }
}

function disconnect(current: Bridge): void {
	current.port.close()
	current.errors.close()
	current.worker.postMessage("stop")
}

/** Synchronous storage calls and asynchronous work share one owning Go process. */
export function createGoQuery(executable: () => string, script: () => string) {
	let bridge: Bridge | undefined
	function fail(current: Bridge, error: Error): void {
		if (current.failure) return
		current.failure = error
		if (bridge === current) bridge = undefined
		for (const reject of current.pending) reject(error)
		disconnect(current)
	}
	function connection(): Bridge {
		if (!bridge) {
			const current = connect(executable(), script())
			current.errors.on("message", (message: { error: string; fatal?: boolean }) =>
				fail(current, new GoTransportError(message.error, !message.fatal)),
			)
			current.errors.on("close", () => fail(current, new GoTransportError("Go supervisor disconnected")))
			current.errors.unref()
			bridge = current
		}
		return bridge
	}
	function query<T>(request: Record<string, unknown>): T {
		const input = JSON.stringify(request)
		const current = connection()
		if (!Atomics.load(current.state, 1)) {
			Atomics.store(current.state, 0, 0)
			current.port.postMessage({ input, signal: current.state })
			while (!Atomics.load(current.state, 0) && !Atomics.load(current.state, 1)) {
				Atomics.wait(current.state, 0, 0)
			}
		}
		const message = receiveMessageOnPort(current.port)?.message as
			{ output?: string; error?: string; fatal?: boolean } | undefined
		const failure = message
			? undefined
			: (receiveMessageOnPort(current.errors)?.message as { error: string; fatal?: boolean } | undefined)
		if (failure || message?.error !== undefined || !message) {
			const error =
				current.failure ??
				new GoTransportError(
					failure?.error ?? message?.error ?? "Go engine returned no response",
					!(failure?.fatal ?? message?.fatal),
				)
			fail(current, error)
			throw error
		}
		return decodeGoReply<T>(message.output!)
	}
	async function asyncQuery<T>(request: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted()
		const input = JSON.stringify(request)
		const current = connection()
		const { port1, port2 } = new MessageChannel()
		return await new Promise<T>((resolve, reject) => {
			let settled = false
			function finish(error?: Error, value?: T) {
				if (settled) return
				settled = true
				current.pending.delete(onFailure)
				signal?.removeEventListener("abort", abort)
				port1.close()
				if (error) reject(error)
				else resolve(value!)
			}
			const abort = () => {
				port1.postMessage({ cancel: true })
				finish(new Error("Operation cancelled"))
			}
			const onFailure = (error: Error) => finish(error)
			signal?.addEventListener("abort", abort, { once: true })
			current.pending.add(onFailure)
			port1.on("message", (message: { output?: string; error?: string; fatal?: boolean }) => {
				if (message.error !== undefined) {
					fail(current, new GoTransportError(message.error, !message.fatal))
					return
				}
				try {
					finish(undefined, decodeGoReply<T>(message.output!))
				} catch (error) {
					finish(error instanceof Error ? error : new Error(String(error)))
				}
			})
			if (signal?.aborted) {
				abort()
				port2.close()
			} else if (current.failure) {
				finish(current.failure)
				port2.close()
			} else current.port.postMessage({ input, reply: port2 }, [port2])
		})
	}
	return Object.assign(query, { async: asyncQuery })
}
