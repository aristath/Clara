import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { publishSyncAvailable } from "../sync/change-signal"
import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { notifyWakeListeners } from "../automations/event-outbox"
import { EventFileStore } from "./file-store"
import { EventOutbox, newCalendarEvent } from "./outbox"
import type { EventRecord } from "./records"
import {
	normalizeEventInput,
	expandOccurrences,
	normalizedQueryRange,
	occurrenceLimit,
	recurrenceExceptionSuppressions,
	suppressedStarts,
	compareDateObjects,
	itemMatchesQuery,
	type EventItem,
	type EventItemInput,
	type EventItemPatch,
	type EventMutationContext,
	type EventOccurrenceQueryResult,
	type JsonObject,
} from "./model"
export * from "./model"

export interface EventHandle {
	readonly files: EventFileStore
	readonly outbox: EventOutbox
	close(): void
	createItem(input: EventItemInput, context?: EventMutationContext): EventItem
	updateItem(id: number, patch: EventItemPatch, context?: EventMutationContext): EventItem | null
	deleteItem(id: number, context?: EventMutationContext): boolean
	getItem(id: number): EventItem | null
	queryItems(input: { query?: string }): EventItem[]
	queryItemsResult(input: { query?: string }): { items: EventItem[]; warnings: string[] }
	snapshotItems(): EventRecord[]
	queryOccurrences(input: {
		query?: string
		from: JsonObject
		to: JsonObject
		limit?: number
	}): EventOccurrenceQueryResult
	listOccurrences(input: {
		query?: string
		from: JsonObject
		to: JsonObject
	}): EventOccurrenceQueryResult["occurrences"]
}
const EVENT_ROOT = join(CLARA_DIR, "shared", "events")
export function createEventStore(root = EVENT_ROOT): EventHandle {
	const temporary = root === ":memory:"
	if (temporary) root = mkdtempSync(join(tmpdir(), "clara-events-"))
	const files = new EventFileStore(root, root === EVENT_ROOT ? join(CLARA_DIR, "events.sqlite") : undefined)
	const outbox = new EventOutbox(files)
	const publicItem = (record: EventRecord): EventItem => ({
		id: record.id,
		...normalizeEventInput(record),
		title: record.title,
	})
	const get = (id: number) => files.get(id)
	function changed(): void {
		publishSyncAvailable(null, "events")
		requestAutomationScheduleRefresh()
		queueMicrotask(notifyWakeListeners)
	}
	function mutation(
		item: EventItem,
		event: "created" | "updated" | "deleted",
		now: number,
		context?: EventMutationContext,
	) {
		return newCalendarEvent(
			{
				id: `calendar:${randomUUID()}`,
				kind: "calendar",
				occurredAt: now,
				payload: {
					event,
					eventId: item.id,
					calendarId: context?.calendarId ?? calendarIdFromMetadata(item.metadata) ?? "clara",
					title: item.title,
					description: item.description,
					allDay: item.allDay,
					at: item.at,
					duration: item.duration,
					location: typeof item.metadata.location === "string" ? item.metadata.location : null,
					source: context?.devicePubkey ? "android" : "core",
				},
				...(context?.devicePubkey ? { devicePubkey: context.devicePubkey } : {}),
				...(context?.automationLineage?.length ? { lineageRuleIds: context.automationLineage } : {}),
			},
			now,
		)
	}
	const queryItemsResult = (input: { query?: string }) => {
		const result = files.snapshot()
		const query = typeof input.query === "string" ? input.query.trim() : ""
		return {
			items: result.items.map(publicItem).filter((item) => !query || itemMatchesQuery(item, query)),
			warnings: result.warnings,
		}
	}
	const queryOccurrences = (input: {
		query?: string
		from: JsonObject
		to: JsonObject
		limit?: number
	}): EventOccurrenceQueryResult => {
		const range = normalizedQueryRange(input.from, input.to)
		const limit = occurrenceLimit(input.limit)
		// Build suppressions from ALL records, including exceptions moved outside the query window.
		const result = queryItemsResult({})
		const suppressions = recurrenceExceptionSuppressions(result.items)
		const query = typeof input.query === "string" ? input.query.trim() : ""
		let truncated = false
		const occurrences = result.items
			.filter((item) => !query || itemMatchesQuery(item, query))
			.flatMap((item) => {
				const expanded = expandOccurrences(item, range, suppressedStarts(item, suppressions), limit + 1)
				truncated ||= expanded.truncated
				return expanded.occurrences
			})
			.sort((a, b) => compareDateObjects(a.at, b.at) || a.itemId - b.itemId)
		if (occurrences.length > limit) truncated = true
		return {
			occurrences: occurrences.slice(0, limit),
			truncated,
			...(result.warnings.length ? { warnings: result.warnings } : {}),
		}
	}
	return {
		files,
		outbox,
		close() {
			files.records.clear()
			if (temporary) rmSync(root, { recursive: true, force: true })
		},
		createItem(input, context) {
			const normalized = normalizeEventInput(input)
			const now = Date.now()
			// Reserve the ID before publishing a recoverable logical change.
			const id = files.allocate()
			const item: EventRecord = { ...normalized, id, createdAt: now, updatedAt: now, revision: 0 }
			const event = mutation(item, "created", now, context)
			files.commit([item], [], [event])
			changed()
			return publicItem(item)
		},
		updateItem(id, patch, context) {
			files.prepareMutation()
			const current = get(id)
			if (!current) return null
			const normalized = normalizeEventInput({
				title: Object.hasOwn(patch, "title") ? (patch.title ?? "") : current.title,
				description: Object.hasOwn(patch, "description") ? (patch.description ?? "") : current.description,
				allDay: Object.hasOwn(patch, "allDay") ? patch.allDay : current.allDay,
				metadata: Object.hasOwn(patch, "metadata") ? patch.metadata : current.metadata,
				at: Object.hasOwn(patch, "at") ? patch.at! : current.at,
				duration: Object.hasOwn(patch, "duration") ? patch.duration : current.duration,
				recurrence: Object.hasOwn(patch, "recurrence") ? patch.recurrence : current.recurrence,
			})
			const now = Date.now()
			const item: EventRecord = { ...current, ...normalized, revision: current.revision + 1, updatedAt: now }
			files.commit([item], [], [mutation(item, "updated", now, context)])
			changed()
			return publicItem(item)
		},
		deleteItem(id, context) {
			files.prepareMutation()
			const current = get(id)
			if (!current) return false
			files.commit([], [id], [mutation(current, "deleted", Date.now(), context)])
			changed()
			return true
		},
		getItem(id) {
			const item = get(id)
			return item ? publicItem(item) : null
		},
		queryItems(input) {
			const result = queryItemsResult(input)
			for (const warning of result.warnings) console.warn(warning)
			return result.items
		},
		queryItemsResult,
		snapshotItems() {
			return files.snapshot(true).items
		},
		queryOccurrences,
		listOccurrences(input) {
			const result = queryOccurrences(input)
			for (const warning of result.warnings ?? []) console.warn(warning)
			return result.occurrences
		},
	}
}
let eventHandle: EventHandle | null = null
export function getEventHandle(): EventHandle {
	eventHandle ??= createEventStore()
	return eventHandle
}
export function __setEventHandleForTests(handle: EventHandle | null): void {
	eventHandle = handle
}
function calendarIdFromMetadata(metadata: JsonObject): string | null {
	if (typeof metadata.calendarId === "string" && metadata.calendarId.trim()) return metadata.calendarId.trim()
	const android = metadata.androidCalendar
	if (android && typeof android === "object" && !Array.isArray(android)) {
		const id = (android as JsonObject).provider_calendar_id
		if (typeof id === "string" && id.trim()) return id.trim()
	}
	return null
}
