interface RunEntry {
	status: 'running' | 'done' | 'error' | 'cancelled'
	events: string[]
	listeners: Set<(line: string) => void>
	abort: AbortController
	dropped: number
}

const MAX_EVENTS = 1000
const runs = new Map<string, RunEntry>()

export function startRun(id: string): RunEntry {
	const entry: RunEntry = {
		status: 'running',
		events: [],
		listeners: new Set(),
		abort: new AbortController(),
		dropped: 0,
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
	const line = `data: ${JSON.stringify(event)}\n\n`
	if ((event as any).type !== 'node:token') {
		entry.events.push(line)
		if (entry.events.length > MAX_EVENTS) {
			// FIFO drop oldest. Counter is consumed by the GET reconnection path
			// to surface a synthetic truncation marker to the client.
			entry.events.shift()
			entry.dropped++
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
