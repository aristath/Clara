import type { AutomationStore } from "./store"
import type { AutomationEvent } from "./evaluator"
export interface AutomationEventOutboxEntry {
	event: AutomationEvent
	createdAt: number
	attempts: number
	nextAttemptAt: number
	lastError: string | null
}
const wakeListeners = new Set<() => void>()
export function ensureAutomationEventOutbox(store: AutomationStore): void {
	store.files.ensure()
}
export function enqueueAutomationEvent(
	store: AutomationStore,
	event: AutomationEvent,
	createdAt = Date.now(),
): boolean {
	const added = store.atomic(() => store.files.query<boolean>("eventEnqueue", { event, createdAt }))
	if (added) queueMicrotask(notifyWakeListeners)
	return added
}
export function pendingAutomationEvents(
	store: AutomationStore,
	now = Date.now(),
	limit = 100,
): AutomationEventOutboxEntry[] {
	return store.files.query("eventPending", { now, limit })
}
export function hasAutomationEvent(store: AutomationStore, id: string): boolean {
	return store.files.query("eventHas", { id })
}
export function nextAutomationEventAttemptAt(store: AutomationStore): number | null {
	return store.files.query("eventNext")
}
export function markAutomationEventDelivered(store: AutomationStore, id: string, now = Date.now()): boolean {
	return store.atomic(() => store.files.query("eventDelivered", { id, now }))
}
export function markAutomationEventFailed(store: AutomationStore, id: string, error: string, now = Date.now()): number {
	return store.atomic(() => store.files.query("eventFailed", { id, error, now }))
}
export function pruneAutomationEventOutbox(store: AutomationStore, before: number): number {
	return store.atomic(() => store.files.query("eventPrune", { now: before }))
}
export function subscribeAutomationEventWake(listener: () => void): () => void {
	wakeListeners.add(listener)
	return () => wakeListeners.delete(listener)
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
