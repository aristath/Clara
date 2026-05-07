interface RunEntry {
	status: 'running' | 'done' | 'error' | 'cancelled'
	events: string[]
	listeners: Set<(line: string) => void>
	abort: AbortController
	dropped: number
	tokenBuffers: Map<string, string>
}

const MAX_EVENTS = 1000
const MAX_TOKEN_BUFFER_CHARS = 8192
const runs = new Map<string, RunEntry>()

interface RunEventShape {
	type?: unknown
	id?: unknown
	text?: unknown
}

function eventShape(event: object): RunEventShape {
	return event as RunEventShape
}

export function startRun(id: string): RunEntry {
	const entry: RunEntry = {
		status: 'running',
		events: [],
		listeners: new Set(),
		abort: new AbortController(),
		dropped: 0,
		tokenBuffers: new Map(),
	}
	runs.set(id, entry)
	return entry
}

export function abortRun(id: string) {
	runs.get(id)?.abort.abort()
}

export function emitToRun(id: string, event: object) {
	const entry = runs.get(id)
	if (!entry) return
	const shaped = eventShape(event)
	const line = `data: ${JSON.stringify(event)}\n\n`
	if (shaped.type === 'node:token') {
		if (typeof shaped.id === 'string' && typeof shaped.text === 'string') {
			const previous = entry.tokenBuffers.get(shaped.id) ?? ''
			entry.tokenBuffers.set(shaped.id, (previous + shaped.text).slice(-MAX_TOKEN_BUFFER_CHARS))
		}
	} else {
		entry.events.push(line)
		if (entry.events.length > MAX_EVENTS) {
			// FIFO drop oldest. Counter is consumed by the GET reconnection path
			// to surface a synthetic truncation marker to the client.
			entry.events.shift()
			entry.dropped++
		}
		if (
			(shaped.type === 'node:complete' || shaped.type === 'node:error')
			&& typeof shaped.id === 'string'
		) {
			entry.tokenBuffers.delete(shaped.id)
		}
	}
	for (const fn of entry.listeners) fn(line)
}

export function finishRun(id: string, status: 'done' | 'error' | 'cancelled') {
	const entry = runs.get(id)
	if (!entry) return
	entry.status = status
	setTimeout(() => runs.delete(id), 5 * 60 * 1000)
}

export function getRun(id: string): RunEntry | undefined {
	return runs.get(id)
}
