export interface ActivityEnvelope {
	seq: number
	ts: string
	type: string
	event: Record<string, unknown>
}

export type ActivityListener = (event: ActivityEnvelope) => void

const DEFAULT_BUFFER_SIZE = 5000
const bufferSize = Math.max(100, Number(process.env.ACTIVITY_BUFFER_SIZE || DEFAULT_BUFFER_SIZE))

let nextSeq = 1
const events: ActivityEnvelope[] = []
const listeners = new Set<ActivityListener>()

export function emitActivity(event: Record<string, unknown>): ActivityEnvelope {
	const type = typeof event.type === "string" && event.type.trim() ? event.type : "activity"
	const ts = new Date().toISOString()
	const envelope: ActivityEnvelope = {
		seq: nextSeq++,
		ts,
		type,
		event: { ...event, type, ts },
	}

	events.push(envelope)
	while (events.length > bufferSize) events.shift()

	for (const listener of listeners) {
		try { listener(envelope) } catch { listeners.delete(listener) }
	}

	return envelope
}

export function subscribeActivity(listener: ActivityListener): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

export function recentActivity(sinceSeq = 0): ActivityEnvelope[] {
	return events.filter((event) => event.seq > sinceSeq)
}

export function encodeActivitySse(envelope: ActivityEnvelope): string {
	return [
		`id: ${envelope.seq}`,
		`event: ${envelope.type}`,
		`data: ${JSON.stringify(envelope)}`,
		"",
		"",
	].join("\n")
}

export function resetActivityForTests() {
	nextSeq = 1
	events.length = 0
	listeners.clear()
}
