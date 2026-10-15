import type { AutomationEventOutboxEntry } from "../automations/event-outbox.ts"
import { finite, isObject } from "./records.ts"
export interface TodoOutboxRecord extends AutomationEventOutboxEntry {
	revision: number
	deliveredAt: number | null
}
export function parseTodoOutbox(value: unknown): TodoOutboxRecord {
	if (
		!isObject(value) ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 0 ||
		!isObject(value.event) ||
		typeof value.event.id !== "string" ||
		!value.event.id ||
		typeof value.event.kind !== "string" ||
		!finite(value.event.occurredAt) ||
		!isObject(value.event.payload) ||
		!finite(value.createdAt) ||
		!Number.isSafeInteger(value.attempts) ||
		(value.attempts as number) < 0 ||
		!finite(value.nextAttemptAt) ||
		!(value.lastError === null || typeof value.lastError === "string") ||
		!(value.deliveredAt === null || finite(value.deliveredAt))
	)
		throw new Error("Invalid todo automation outbox record")
	return structuredClone(value as unknown as TodoOutboxRecord)
}
