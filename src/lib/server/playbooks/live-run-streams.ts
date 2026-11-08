import { randomUUID } from "node:crypto"
import { domainTransport, executionHostIdentity, registerExecutionHost } from "../core/domain-client"
import { GoTransportError } from "../core/go-engine"
import { decodeGoValues, encodeGoValues } from "../core/go-values"

interface StreamState {
	lastCall?: string
	generation: string
	status: "running" | "done" | "error" | "cancelled"
	events: string[]
	dropped: number
	tokenBuffers: [string, string][]
	aborted: boolean
	line?: string
	terminal?: boolean
}
interface StreamReply {
	stream: StreamState
	lines?: string[]
	done?: boolean
}

// Only physical connections and abort handles remain in this adapter. Every
// retained replay snapshot, event classification and expiry decision comes from Go.
class LiveRunStream {
	writer?: (line: string) => void
	readonly listeners = new Set<(line: string, terminal?: boolean) => void>()
	constructor(
		readonly id: string,
		public state: StreamState,
		readonly abort: AbortController,
	) {}
	get status() {
		return this.state.status
	}
	get events() {
		return this.state.events
	}
	get dropped() {
		return this.state.dropped
	}
	get tokenBuffers() {
		return new Map(this.state.tokenBuffers)
	}
}

const streams = new Map<string, LiveRunStream>()

export function setNativePlaybookWriter(id: string, write: (line: string) => void) {
	const entry = streams.get(id)
	if (entry) entry.writer = write
	return () => {
		if (entry?.writer === write) entry.writer = undefined
	}
}

/** Opaque native replay plus physical delivery; no execution/replay policy. */
export function deliverNativePlaybookStream(args: {
	host: string
	id: string
	stream: StreamState
	line?: string
	terminal?: boolean
}) {
	if (args.host !== executionHostIdentity || !args.stream) return
	let entry = streams.get(args.id)
	const duplicate = entry?.state.lastCall === args.stream.lastCall
	if (!entry) {
		entry = new LiveRunStream(args.id, args.stream, new AbortController())
		streams.set(args.id, entry)
	} else entry.state = args.stream
	if (duplicate || typeof args.line !== "string") return
	for (const listener of entry.listeners) {
		try {
			listener(args.line, args.terminal)
		} catch {
			entry.listeners.delete(listener)
		}
	}
	try {
		entry.writer?.(args.line)
	} catch {
		entry.writer = undefined
	}
}

function query(command: string, id: string, entry?: LiveRunStream, fields: Record<string, unknown> = {}) {
	registerExecutionHost()
	const request = encodeGoValues({
		domain: "playbook-stream",
		host: executionHostIdentity,
		id,
		command,
		callId: randomUUID(),
		stream: entry?.state,
		...fields,
	})
	const read = () => {
		const reply = decodeGoValues(domainTransport<{ result: StreamReply | null; error?: string }>(request))
		if (reply.error) throw new Error(reply.error)
		if (reply.result && entry) entry.state = reply.result.stream
		return reply.result
	}
	try {
		return read()
	} catch (error) {
		if (!(error instanceof GoTransportError && error.recoverable)) throw error
		// The exact same command identity is safe after a lost native reply.
		return read()
	}
}

export function startLiveRunStream(id: string, abort: AbortController = new AbortController()): LiveRunStream {
	const result = query("start", id)!
	const stream = new LiveRunStream(id, result.stream, abort)
	streams.set(id, stream)
	return stream
}

export function abortLiveRunStream(id: string) {
	const entry = streams.get(id)
	if (entry && query("abort", id, entry)?.stream.aborted) entry.abort.abort()
}

export function emitToLiveRunStream(id: string, event: object) {
	const entry = streams.get(id)
	if (!entry) return
	const result = query("emit", id, entry, { event })
	if (result) for (const listener of entry.listeners) listener(result.stream.line!, result.stream.terminal)
}

export function finishLiveRunStream(id: string, status: "done" | "error" | "cancelled") {
	const entry = streams.get(id)
	if (!entry) return
	const result = query("finish", id, entry, { status })
	if (result) for (const listener of entry.listeners) listener(result.stream.line!, result.stream.terminal)
}

export function getLiveRunStream(id: string): LiveRunStream | undefined {
	const entry = streams.get(id)
	if (!entry) return undefined
	if (query("get", id, entry)) return entry
	streams.delete(id)
	return undefined
}

export function expireNativePlaybookStream(host: string, id: string, generation: string) {
	const entry = streams.get(id)
	if (host === executionHostIdentity && entry?.state.generation === generation) streams.delete(id)
}

export function replayLiveRunStream(entry: LiveRunStream) {
	const reply = query("replay", entry.id, entry)
	return { lines: reply?.lines ?? [], done: reply?.done ?? true }
}

export function observeNativePlaybookStream(id: string) {
	registerExecutionHost()
	return { host: executionHostIdentity, stream: streams.get(id)?.state }
}

export function observeNativePlaybookStreams() {
	return [...streams.values()].map((entry) => ({ host: executionHostIdentity, id: entry.id, stream: entry.state }))
}
