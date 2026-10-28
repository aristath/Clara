import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { readFileSync } from "node:fs"
import type { Socket } from "node:net"
import { resolve } from "node:path"

type Result = Record<string, unknown>
interface Pending {
	resolve: (result: Result) => void
	reject: (error: Error) => void
	signal?: AbortSignal
	abort: () => void
}
interface Worker {
	child: ChildProcessWithoutNullStreams
	pending: Map<number, Pending>
	maxRequestBytes: number
	maxResponseBytes: number
}
let worker: Worker | undefined
let nextId = 0

function references(state: Worker) {
	for (const stream of [state.child.stdin, state.child.stdout, state.child.stderr]) {
		const socket = stream as Socket
		if (state.pending.size) socket.ref()
		else socket.unref()
	}
}
function settle(state: Worker, id: number, error?: Error, result?: Result) {
	const pending = state.pending.get(id)
	if (!pending) return
	state.pending.delete(id)
	pending.signal?.removeEventListener("abort", pending.abort)
	if (error) pending.reject(error)
	else pending.resolve(result!)
	references(state)
}
function fail(state: Worker, error: Error) {
	if (worker === state) worker = undefined
	for (const id of state.pending.keys()) settle(state, id, error)
	state.child.kill()
}
function start(): Worker {
	if (worker) return worker
	const configPath = resolve("data/cooking.json")
	const config = JSON.parse(readFileSync(configPath, "utf8")) as {
		limits: { maxRequestBytes: number; maxResponseBytes: number }
	}
	const { maxRequestBytes, maxResponseBytes } = config.limits
	if (![maxRequestBytes, maxResponseBytes].every((value) => Number.isSafeInteger(value) && value > 0))
		throw new Error("Cooking config requires positive request and response byte safeguards")
	const child = spawn(resolve(".bin/epicure"), [configPath], { stdio: ["pipe", "pipe", "pipe"] })
	const state: Worker = { child, pending: new Map(), maxRequestBytes, maxResponseBytes }
	worker = state
	let parts: Buffer[] = [],
		size = 0,
		diagnostic = ""
	child.stdout.on("data", (chunk: Buffer) => {
		let start = 0
		while (start < chunk.length) {
			const newline = chunk.indexOf(10, start)
			const end = newline < 0 ? chunk.length : newline
			const part = chunk.subarray(start, end)
			size += part.length
			if (size > state.maxResponseBytes) {
				fail(state, new Error("Cooking response exceeds configured byte safeguard"))
				return
			}
			parts.push(part)
			if (newline < 0) return
			const line = Buffer.concat(parts, size).toString("utf8")
			parts = []
			size = 0
			start = newline + 1
			try {
				const reply = JSON.parse(line) as { id: number; result?: Result; error?: string }
				if (
					!Number.isSafeInteger(reply.id) ||
					(!reply.error && (!reply.result || typeof reply.result !== "object" || Array.isArray(reply.result)))
				)
					throw new Error("Invalid cooking response")
				settle(state, reply.id, reply.error ? new Error(reply.error) : undefined, reply.result)
			} catch (error) {
				fail(state, error instanceof Error ? error : new Error(String(error)))
				return
			}
		}
	})
	child.stderr.on("data", (chunk: Buffer) => {
		diagnostic = (diagnostic + chunk.toString("utf8")).slice(-state.maxResponseBytes)
	})
	child.stdin.on("error", (error) => fail(state, error))
	child.once("error", (error) => fail(state, error))
	const stop = () => {
		child.kill()
	}
	process.once("exit", stop)
	child.once("close", () => {
		process.removeListener("exit", stop)
		fail(state, new Error(diagnostic.trim() || "Cooking engine exited"))
	})
	child.unref()
	references(state)
	return state
}

/** Queries share one local Go child. Model data stays outside Clara's Node heap. */
export async function cookingQuery(
	operation: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Result> {
	signal?.throwIfAborted()
	const state = start(),
		id = ++nextId
	const line = JSON.stringify({ id, operation, args }) + "\n"
	if (Buffer.byteLength(line) > state.maxRequestBytes)
		return Promise.reject(new Error("Cooking request exceeds configured byte safeguard"))
	return new Promise((resolve, reject) => {
		const abort = () => {
			if (!state.pending.has(id)) return
			state.child.stdin.write(JSON.stringify({ cancel: id }) + "\n")
			settle(state, id, new Error("Cooking operation cancelled"))
		}
		state.pending.set(id, { resolve, reject, signal, abort })
		references(state)
		signal?.addEventListener("abort", abort, { once: true })
		if (signal?.aborted) {
			abort()
			return
		}
		state.child.stdin.write(line)
	})
}

export function closeCookingEngine() {
	if (worker) fail(worker, new Error("Cooking engine closed"))
}
