import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads"
import type { MessagePort } from "node:worker_threads"
import { getSystemErrorName } from "node:util"

export function decodeGoReply<T>(output: string): T {
	const reply = JSON.parse(output) as { value: T; error?: string; code?: string; errno?: number; published?: boolean }
	if (reply.error !== undefined) {
		const code = reply.errno === undefined ? reply.code : getSystemErrorName(reply.errno)
		throw Object.assign(new Error(reply.error), { code, errno: reply.errno, published: reply.published })
	}
	return reply.value
}

interface Bridge {
	worker: Worker
	port: MessagePort
	errors: MessagePort
	state: Int32Array
}

// The supervisor carries no document data. It can wake a synchronous caller even
// if the I/O worker throws, exits or is terminated before sending its response.
const supervisor = `
const { Worker, workerData, parentPort } = require("node:worker_threads")
const { port, errors, state, script, executable } = workerData
function fail(error) {
 if (Atomics.compareExchange(state, 1, 0, 1) !== 0) return
 errors.postMessage({ error: error instanceof Error ? error.message : String(error) })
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
	return { worker, port: port1, errors, state }
}

function disconnect(current: Bridge): void {
	current.port.close()
	current.errors.close()
	current.worker.postMessage("stop")
}

/** Keep the existing synchronous storage contract and mutation ordering. */
export function createGoQuery(executable: () => string, script: () => string) {
	let bridge: Bridge | undefined
	return function query<T>(request: Record<string, unknown>): T {
		const input = JSON.stringify(request)
		const current = (bridge ??= connect(executable(), script()))
		if (!Atomics.load(current.state, 1)) {
			Atomics.store(current.state, 0, 0)
			current.port.postMessage({ input, signal: current.state })
			if (!Atomics.load(current.state, 1)) Atomics.wait(current.state, 0, 0)
		}
		const message = receiveMessageOnPort(current.port)?.message as { output?: string; error?: string } | undefined
		const failure = message
			? undefined
			: (receiveMessageOnPort(current.errors)?.message as { error: string } | undefined)
		if (failure || message?.error !== undefined || !message) {
			bridge = undefined
			disconnect(current)
			throw new Error(failure?.error ?? message?.error ?? "Go engine returned no response")
		}
		return decodeGoReply<T>(message.output!)
	}
}
