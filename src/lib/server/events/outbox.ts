import { isDeepStrictEqual } from "node:util"
import type { AutomationEvent } from "../automations/evaluator"
import { normalizedOutboxEvent, notifyWakeListeners } from "../automations/event-outbox"
import { EventFileStore, outboxRelativePath } from "./file-store"
import { parseEventOutbox, type EventOutboxRecord } from "./outbox-records"

export function newCalendarEvent(event: AutomationEvent, createdAt = Date.now()): EventOutboxRecord {
	const normalized = normalizedOutboxEvent(event)
	if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > 256 * 1024)
		throw new Error("automation_event_too_large")
	if (!Number.isSafeInteger(createdAt) || createdAt < 0) throw new Error("automation_event_created_at_invalid")
	return {
		revision: 0,
		event: normalized,
		createdAt,
		attempts: 0,
		nextAttemptAt: createdAt,
		lastError: null,
		deliveredAt: null,
	}
}
export class EventOutbox {
	readonly files: EventFileStore
	constructor(files: EventFileStore) {
		this.files = files
	}
	enqueue(event: AutomationEvent, createdAt = Date.now()): boolean {
		const entry = newCalendarEvent(event, createdAt),
			path = outboxRelativePath(event.id)
		this.files.prepareMutation()
		if (this.files.has(path)) {
			if (!isDeepStrictEqual(this.files.records.read(path, parseEventOutbox).event, entry.event))
				throw new Error("automation_event_id_conflict")
			return false
		}
		this.files.commit([], [], [entry])
		queueMicrotask(notifyWakeListeners)
		return true
	}
	has(id: string): boolean {
		this.files.prepareMutation()
		return this.files.has(outboxRelativePath(id))
	}
	pending(now = Date.now(), limit = 100): EventOutboxRecord[] {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new Error("automation_event_limit_invalid")
		const result: EventOutboxRecord[] = []
		for (const entry of this.files.outboxRecords())
			if (entry.deliveredAt === null && entry.nextAttemptAt <= now) {
				result.push(entry)
				result.sort((a, b) => a.createdAt - b.createdAt || a.event.id.localeCompare(b.event.id))
				if (result.length > limit) result.pop()
			}
		return result
	}
	nextAttemptAt(): number | null {
		let next: number | null = null
		for (const entry of this.files.outboxRecords())
			if (entry.deliveredAt === null)
				next = next === null ? entry.nextAttemptAt : Math.min(next, entry.nextAttemptAt)
		return next
	}
	delivered(id: string, at = Date.now()): boolean {
		this.files.prepareMutation()
		const path = outboxRelativePath(id)
		if (!this.files.has(path)) return false
		const record = this.files.records.read(path, parseEventOutbox)
		if (record.deliveredAt !== null) return false
		this.files.records.write(
			path,
			{ ...record, revision: record.revision + 1, deliveredAt: at, lastError: null },
			parseEventOutbox,
		)
		return true
	}
	failed(id: string, error: string, now = Date.now()): number {
		this.files.prepareMutation()
		const path = outboxRelativePath(id),
			record = this.files.records.read(path, parseEventOutbox)
		if (record.deliveredAt !== null) throw new Error("automation_event_not_pending")
		const attempts = Math.min(record.attempts + 1, 1000000),
			nextAttemptAt = now + Math.min(3600000, 1000 * 2 ** Math.min(attempts - 1, 12))
		this.files.records.write(
			path,
			{
				...record,
				revision: record.revision + 1,
				attempts,
				nextAttemptAt,
				lastError: error.trim().slice(0, 1000) || "Unknown dispatch failure",
			},
			parseEventOutbox,
		)
		return nextAttemptAt
	}
	prune(before: number): number {
		let count = 0
		for (const entry of this.files.outboxRecords())
			if (entry.deliveredAt !== null && entry.deliveredAt < before) {
				this.files.remove(outboxRelativePath(entry.event.id))
				count++
			}
		return count
	}
}
