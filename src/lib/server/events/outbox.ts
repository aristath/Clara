import type { AutomationEvent } from "../automations/evaluator"
import { notifyWakeListeners, type AutomationEventOutboxEntry } from "../automations/event-outbox"
import { eventQuery } from "./storage-engine"

export interface EventOutboxRecord extends AutomationEventOutboxEntry {
	revision: number
	deliveredAt: number | null
}
export class EventOutbox {
	constructor(
		private readonly root: string,
		private readonly handle: string,
	) {}
	private query<T>(op: string, request: Record<string, unknown> = {}): T {
		return eventQuery<T>({ directory: this.root, handle: this.handle, op, ...request })
	}
	enqueue(event: AutomationEvent, createdAt = Date.now()): boolean {
		const added = this.query<boolean>("enqueue", { event, createdAt })
		if (added) queueMicrotask(notifyWakeListeners)
		return added
	}
	has(id: string): boolean {
		return this.query("has", { id })
	}
	pending(now = Date.now(), limit = 100): EventOutboxRecord[] {
		return this.query("pending", { at: now, limit })
	}
	nextAttemptAt(): number | null {
		return this.query("nextAttemptAt")
	}
	delivered(id: string, at = Date.now()): boolean {
		return this.query("delivered", { id, at })
	}
	failed(id: string, error: string, now = Date.now()): number {
		return this.query("failed", { id, error, at: now })
	}
	prune(before: number): number {
		return this.query("prune", { at: before })
	}
}
