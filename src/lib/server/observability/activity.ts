import { randomUUID } from "node:crypto"
import { DEFAULT_ACTIVITY_HEARTBEAT_MS, normalizeActivityHeartbeatMs } from "@clara/shared"

export interface ActivityEnvelope {
	seq: number
	ts: string
	type: string
	event: Record<string, unknown>
}

export type ActivityListener = (event: ActivityEnvelope) => void

const DEFAULT_BUFFER_SIZE = 5000
// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- an empty env value must fall through to the default; `??` would keep "" and yield Number("") = 0
const bufferSize = Math.max(100, Number(process.env.ACTIVITY_BUFFER_SIZE || DEFAULT_BUFFER_SIZE))
const initialHeartbeatMs = normalizeActivityHeartbeatMs(
	process.env.ACTIVITY_HEARTBEAT_MS ?? DEFAULT_ACTIVITY_HEARTBEAT_MS,
)

let instance = randomUUID()
let nextSeq = 1
const startedAt = Date.now()
const events: ActivityEnvelope[] = []
const listeners = new Set<ActivityListener>()
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let heartbeatMs = initialHeartbeatMs

export function emitActivity(event: Record<string, unknown>): ActivityEnvelope {
	return broadcastActivity(event, true)
}
/** Completion notifications are handed to connected clients without retaining job history. */
export function emitTransientActivity(event: Record<string, unknown>): ActivityEnvelope {
	return broadcastActivity(event, false)
}
function broadcastActivity(event: Record<string, unknown>, retain: boolean): ActivityEnvelope {
	const type = typeof event.type === "string" && event.type.trim() ? event.type : "activity"
	const ts = new Date().toISOString()
	const envelope: ActivityEnvelope = {
		seq: nextSeq++,
		ts,
		type,
		event: { ...event, type, ts },
	}

	if (retain) {
		events.push(envelope)
		while (events.length > bufferSize) events.shift()
	}

	for (const listener of listeners) {
		try {
			listener(envelope)
		} catch {
			listeners.delete(listener)
		}
	}

	return envelope
}

export function subscribeActivity(listener: ActivityListener): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

/** An epoch distinguishes a restart from an ordinary empty replay. */
export function activityReplayState() {
	return { instance, first: events[0]?.seq ?? nextSeq, last: nextSeq - 1 }
}

export function recentActivity(sinceSeq = 0): ActivityEnvelope[] {
	return events.filter((event) => event.seq > sinceSeq)
}

export function activityVisibleToUser(envelope: ActivityEnvelope, userId: string): boolean {
	const eventUserId = envelope.event.userId
	return typeof eventUserId !== "string" || eventUserId === userId
}

export function encodeActivitySse(envelope: ActivityEnvelope): string {
	return [`id: ${envelope.seq}`, `event: ${envelope.type}`, `data: ${JSON.stringify(envelope)}`, "", ""].join("\n")
}

export function stopActivityHeartbeat(): void {
	if (heartbeatTimer) clearInterval(heartbeatTimer)
	heartbeatTimer = null
}

export function resetActivityForTests() {
	stopActivityHeartbeat()
	heartbeatMs = initialHeartbeatMs
	instance = randomUUID()
	nextSeq = 1
	events.length = 0
	listeners.clear()
}

export function heartbeatEvent(now = Date.now()): Record<string, unknown> {
	const memory = process.memoryUsage()
	return {
		type: "system.heartbeat",
		scope: "system",
		status: "ok",
		pid: process.pid,
		uptimeSeconds: Math.round(process.uptime()),
		startedAt,
		now,
		heartbeatMs,
		memory: {
			rss: memory.rss,
			heapUsed: memory.heapUsed,
			heapTotal: memory.heapTotal,
			external: memory.external,
		},
	}
}

export function startActivityHeartbeat(intervalMs?: unknown): void {
	if (intervalMs !== undefined && heartbeatTimer) {
		configureActivityHeartbeat(intervalMs)
		return
	}
	if (intervalMs !== undefined) heartbeatMs = normalizeActivityHeartbeatMs(intervalMs)
	if (heartbeatTimer) return
	emitActivity({
		type: "system.started",
		scope: "system",
		status: "ok",
		pid: process.pid,
		startedAt,
		heartbeatMs,
	})
	emitActivity(heartbeatEvent())
	heartbeatTimer = setInterval(() => emitActivity(heartbeatEvent()), heartbeatMs)
	heartbeatTimer.unref?.()
}

export function configureActivityHeartbeat(intervalMs: unknown): void {
	const nextHeartbeatMs = normalizeActivityHeartbeatMs(intervalMs)
	if (nextHeartbeatMs === heartbeatMs) return
	heartbeatMs = nextHeartbeatMs
	if (!heartbeatTimer) return
	clearInterval(heartbeatTimer)
	emitActivity(heartbeatEvent())
	heartbeatTimer = setInterval(() => emitActivity(heartbeatEvent()), heartbeatMs)
	heartbeatTimer.unref?.()
}
