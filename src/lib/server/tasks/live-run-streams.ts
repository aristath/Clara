interface LiveRunStream {
	status: 'running' | 'done' | 'error' | 'cancelled'
	events: string[]
	listeners: Set<(line: string) => void>
	abort: AbortController
	dropped: number
	tokenBuffers: Map<string, string>
}

const MAX_EVENTS = 1000
const MAX_TOKEN_BUFFER_CHARS = 8192
const streams = new Map<string, LiveRunStream>()

interface RunEventShape {
	type?: unknown
	id?: unknown
	text?: unknown
}

function eventShape(event: object): RunEventShape {
	return event as RunEventShape
}

export function startLiveRunStream(id: string): LiveRunStream {
	const stream: LiveRunStream = {
		status: 'running',
		events: [],
		listeners: new Set(),
		abort: new AbortController(),
		dropped: 0,
		tokenBuffers: new Map(),
	}
	streams.set(id, stream)
	return stream
}

export function abortLiveRunStream(id: string) {
	streams.get(id)?.abort.abort()
}

export function emitToLiveRunStream(id: string, event: object) {
	const stream = streams.get(id)
	if (!stream) return
	const shaped = eventShape(event)
	const line = `data: ${JSON.stringify(event)}\n\n`
	if (shaped.type === 'node:token') {
		if (typeof shaped.id === 'string' && typeof shaped.text === 'string') {
			const previous = stream.tokenBuffers.get(shaped.id) ?? ''
			stream.tokenBuffers.set(shaped.id, (previous + shaped.text).slice(-MAX_TOKEN_BUFFER_CHARS))
		}
	} else {
		stream.events.push(line)
		if (stream.events.length > MAX_EVENTS) {
			// FIFO drop oldest. Counter is consumed by the GET reconnection path
			// to surface a synthetic truncation marker to the client.
			stream.events.shift()
			stream.dropped++
		}
		if (
			(shaped.type === 'node:complete' || shaped.type === 'node:error')
			&& typeof shaped.id === 'string'
		) {
			stream.tokenBuffers.delete(shaped.id)
		}
	}
	for (const fn of stream.listeners) fn(line)
}

export function finishLiveRunStream(id: string, status: 'done' | 'error' | 'cancelled') {
	const stream = streams.get(id)
	if (!stream) return
	stream.status = status
	setTimeout(() => streams.delete(id), 5 * 60 * 1000)
}

export function getLiveRunStream(id: string): LiveRunStream | undefined {
	return streams.get(id)
}
