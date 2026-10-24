import type { AutomationStore } from "./store"
import { canonicalJsonLoose } from "./canonical"
import type { AutomationEvent } from "./evaluator"
export interface AutomationEventOutboxEntry {
	event: AutomationEvent
	createdAt: number
	attempts: number
	nextAttemptAt: number
	lastError: string | null
}
type WakeListener = () => void
const wakeListeners = new Set<WakeListener>()
const EVENT_KINDS = new Set(["time", "calendar", "todo", "clara"])
const MAX_EVENT_BYTES = 256 * 1024
const MAX_EVENT_ID = 200
const MAX_LINEAGE_DEPTH = 8
const MAX_ERROR = 1000
const MAX_ATTEMPTS = 1000000
export function ensureAutomationEventOutbox(store: AutomationStore): void {
	store.files.ensure()
}
interface EventRecord extends AutomationEventOutboxEntry {
	id: string
	deliveredAt: number | null
}
const blocked = new WeakMap<AutomationStore, Map<string, number>>()
function blockedEvents(store: AutomationStore) {
	let map = blocked.get(store)
	if (!map) blocked.set(store, (map = new Map<string, number>()))
	return map
}
function entry(record: EventRecord): AutomationEventOutboxEntry {
	return {
		event: record.event,
		createdAt: record.createdAt,
		attempts: record.attempts,
		nextAttemptAt: record.nextAttemptAt,
		lastError: record.lastError,
	}
}
export function enqueueAutomationEvent(
	store: AutomationStore,
	input: AutomationEvent,
	createdAt = Date.now(),
): boolean {
	const event = normalizedOutboxEvent(input),
		encoded = canonicalJsonLoose(event)
	if (Buffer.byteLength(encoded, "utf8") > MAX_EVENT_BYTES) throw new Error("automation_event_too_large")
	if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error("automation_event_created_at_invalid")
	return store.atomic(() => {
		store.files.assertAvailable()
		const existing = store.files.read<EventRecord>("events", event.id)
		if (existing) {
			if (canonicalJsonLoose(existing.event) !== encoded) throw new Error("automation_event_id_conflict")
			return false
		}
		store.files.put(
			"events",
			event.id,
			{
				event,
				createdAt,
				deliveredAt: null,
				attempts: 0,
				nextAttemptAt: createdAt,
				lastError: null,
			},
			["event"],
		)
		queueMicrotask(notifyWakeListeners)
		return true
	})
}
export function pendingAutomationEvents(
	store: AutomationStore,
	now = Date.now(),
	limit = 100,
): AutomationEventOutboxEntry[] {
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_event_time_invalid")
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("automation_event_limit_invalid")
	const rows = store.files
		.metadata("events", true)
		.filter((row) => Number(row.nextAttemptAt) <= now && (blockedEvents(store).get(row.id) ?? 0) <= now)
		.sort(
			(a, b) => Number(a.createdAt) - Number(b.createdAt) || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id)),
		)
	const results: AutomationEventOutboxEntry[] = []
	for (const row of rows) {
		try {
			results.push(entry(store.files.read<EventRecord>("events", row.id)!))
			blockedEvents(store).delete(row.id)
		} catch (error) {
			blockedEvents(store).set(row.id, now + 3000)
			console.warn("Automation event payload unavailable; will retry", row.id, error)
		}
		if (results.length === limit) break
	}
	return results
}
export function hasAutomationEvent(store: AutomationStore, eventId: string): boolean {
	const id = boundedText(eventId, MAX_EVENT_ID, "automation_event_id_invalid")
	return store.files.read("events", id) !== null
}
export function nextAutomationEventAttemptAt(store: AutomationStore): number | null {
	const rows = store.files.metadata("events", true)
	return rows.length
		? rows.reduce(
				(next, row) =>
					Math.min(next, Math.max(Number(row.nextAttemptAt), blockedEvents(store).get(row.id) ?? 0)),
				Infinity,
			)
		: null
}
export function markAutomationEventDelivered(
	store: AutomationStore,
	eventId: string,
	deliveredAt = Date.now(),
): boolean {
	if (!Number.isSafeInteger(deliveredAt) || deliveredAt < 0) throw new Error("automation_event_time_invalid")
	const id = boundedText(eventId, MAX_EVENT_ID, "automation_event_id_invalid")
	return store.atomic(() => {
		const current = store.files.read<EventRecord>("events", id)
		if (current?.deliveredAt !== null) return false
		store.files.put("events", id, { ...current, deliveredAt, lastError: null }, ["event"])
		return true
	})
}
export function markAutomationEventFailed(
	store: AutomationStore,
	eventId: string,
	error: string,
	now = Date.now(),
): number {
	if (!Number.isSafeInteger(now) || now < 0) throw new Error("automation_event_time_invalid")
	const id = boundedText(eventId, MAX_EVENT_ID, "automation_event_id_invalid")
	return store.atomic(() => {
		const current = store.files.read<EventRecord>("events", id)
		if (current?.deliveredAt !== null) throw new Error("automation_event_not_pending")
		const attempts = Math.min(current.attempts + 1, MAX_ATTEMPTS),
			nextAttemptAt = now + retryDelayMs(attempts)
		store.files.put(
			"events",
			id,
			{
				...current,
				attempts,
				nextAttemptAt,
				lastError: boundedText(error, MAX_ERROR, "automation_event_error_invalid"),
			},
			["event"],
		)
		return nextAttemptAt
	})
}
export function pruneAutomationEventOutbox(store: AutomationStore, before: number): number {
	if (!Number.isSafeInteger(before) || before < 0) throw new Error("automation_event_time_invalid")
	return store.atomic(() => {
		let count = 0
		for (const row of store.files.metadata("events"))
			if (row.deliveredAt !== null && Number(row.deliveredAt) < before) {
				store.files.remove("events", row.id)
				count++
			}
		return count
	})
}
export function subscribeAutomationEventWake(listener: WakeListener): () => void {
	wakeListeners.add(listener)
	return () => wakeListeners.delete(listener)
}
export function normalizedOutboxEvent(input: AutomationEvent): AutomationEvent {
	if (!input || typeof input !== "object") throw new Error("automation_event_invalid")
	const id = boundedText(input.id, MAX_EVENT_ID, "automation_event_id_invalid")
	if (!EVENT_KINDS.has(input.kind)) throw new Error("automation_event_kind_invalid")
	if (!Number.isSafeInteger(input.occurredAt) || input.occurredAt < 0) {
		throw new Error("automation_event_time_invalid")
	}
	if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
		throw new Error("automation_event_payload_invalid")
	}
	const targetRuleId =
		input.targetRuleId === undefined
			? undefined
			: boundedText(input.targetRuleId, MAX_EVENT_ID, "automation_event_target_invalid")
	const lineageRuleIds = input.lineageRuleIds?.map((lineageId) =>
		boundedText(lineageId, MAX_EVENT_ID, "automation_event_lineage_invalid"),
	)
	if (
		lineageRuleIds &&
		(lineageRuleIds.length > MAX_LINEAGE_DEPTH || new Set(lineageRuleIds).size !== lineageRuleIds.length)
	) {
		throw new Error("automation_event_lineage_invalid")
	}
	return {
		id,
		kind: input.kind,
		occurredAt: input.occurredAt,
		payload: structuredClone(input.payload),
		...(targetRuleId ? { targetRuleId } : {}),
		...(lineageRuleIds?.length ? { lineageRuleIds } : {}),
	}
}
function retryDelayMs(attempts: number): number {
	return Math.min(60 * 60000, 1000 * 2 ** Math.min(attempts - 1, 12))
}
export function notifyWakeListeners(): void {
	for (const listener of wakeListeners) {
		try {
			listener()
		} catch {
			wakeListeners.delete(listener)
		}
	}
}
function boundedText(value: unknown, max: number, error: string): string {
	const text = typeof value === "string" ? value.trim() : ""
	if (!text || text.length > max || hasInvalidControl(text)) throw new Error(error)
	return text
}
function hasInvalidControl(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f || (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true
	}
	return false
}
