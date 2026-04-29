interface RunEntry {
	status: 'running' | 'done' | 'error'
	events: string[]
	listeners: Set<(line: string) => void>
	abort: AbortController
}

const runs = new Map<string, RunEntry>()

export function startRun(id: string): RunEntry {
	const entry: RunEntry = { status: 'running', events: [], listeners: new Set(), abort: new AbortController() }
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
	if ((event as any).type !== 'node:token') entry.events.push(line)
	for (const fn of entry.listeners) fn(line)
}

export function finishRun(id: string, status: 'done' | 'error') {
	const entry = runs.get(id)
	if (!entry) return
	entry.status = status
	setTimeout(() => runs.delete(id), 5 * 60 * 1000)
}

export function getRun(id: string): RunEntry | undefined {
	return runs.get(id)
}
