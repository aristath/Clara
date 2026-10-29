import { calendarQuery, calendarConfig } from "./engine"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { notifyWakeListeners } from "../automations/event-outbox"
import { EventFileStore } from "./file-store"
import { EventOutbox, newCalendarEvent } from "./outbox"
import type { EventRecord } from "./records"
import {
	normalizeEventInput,
	itemMatchesQuery,
	type EventItem,
	type EventItemInput,
	type EventItemPatch,
	type EventMutationContext,
	type EventOccurrenceQueryResult,
	type EventOccurrence,
	type DateInput,
} from "./model"
export * from "./model"

export interface EventHandle {
	readonly files: EventFileStore
	readonly outbox: EventOutbox
	close(): void
	createItem(input: EventItemInput, context?: EventMutationContext): Promise<EventItem>
	updateItem(id: number, patch: EventItemPatch, context?: EventMutationContext): Promise<EventItem | null>
	deleteItem(id: number, context?: EventMutationContext): boolean
	getItem(id: number): EventItem | null
	queryItems(input: { query?: string }): EventItem[]
	queryItemsResult(input: { query?: string }): { items: EventItem[]; warnings: string[] }
	snapshotItems(): EventRecord[]
	queryOccurrences(input: {
		query?: string
		from: DateInput | number
		to: DateInput | number
		limit?: number
		cursor?: string
		signal?: AbortSignal
		descending?: boolean
		startsOnly?: boolean
	}): Promise<EventOccurrenceQueryResult>
}
export interface OccurrenceQuery {
	from: DateInput | number
	to: DateInput | number
	limit?: number
	cursor?: string
	signal?: AbortSignal
	descending?: boolean
	startsOnly?: boolean
	anchorOnly?: boolean
}

/** Shared paging for event-only and combined calendar queries. */
export async function queryEventOccurrences(
	events: EventItem[],
	input: OccurrenceQuery,
): Promise<EventOccurrenceQueryResult> {
	const numeric = typeof input.from === "number" && typeof input.to === "number"
	if ([input.from, input.to].some((value) => typeof value === "number" && !Number.isSafeInteger(value)))
		throw new Error("range epochs must be safe integers")
	const limit = input.limit ?? calendarConfig().pageSize
	if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("occurrence limit must be a positive integer")
	let cursor: { startEpochMs: number; itemId: number; originalStartEpochMs: number; kind?: string } | undefined
	if (input.cursor) {
		try {
			cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as typeof cursor
		} catch {
			throw new Error("invalid occurrence cursor")
		}
		if (
			!cursor ||
			!Number.isSafeInteger(cursor.startEpochMs) ||
			!Number.isSafeInteger(cursor.itemId) ||
			!Number.isSafeInteger(cursor.originalStartEpochMs)
		)
			throw new Error("invalid occurrence cursor")
	}
	const page = await calendarQuery<{
		occurrences: EventOccurrence[]
		nextCursor: typeof cursor | null
		warnings?: string[]
	}>(
		{
			operation: "query",
			...(numeric
				? {}
				: {
						from: typeof input.from === "number" ? new Date(input.from).toISOString() : input.from,
						to: typeof input.to === "number" ? new Date(input.to).toISOString() : input.to,
					}),
			query: {
				events,
				...(numeric ? { fromMs: input.from, toMs: input.to } : {}),
				limit,
				cursor,
				descending: input.descending,
				startsOnly: input.startsOnly,
				anchorOnly: input.anchorOnly,
			},
		},
		input.signal,
	)
	const warnings = page.warnings ?? []
	return {
		occurrences: page.occurrences,
		truncated: page.nextCursor !== null,
		nextCursor: page.nextCursor ? Buffer.from(JSON.stringify(page.nextCursor)).toString("base64url") : null,
		...(warnings.length ? { warnings } : {}),
	}
}

const EVENT_ROOT = join(CLARA_DIR, "shared", "events")
export function createEventStore(root = EVENT_ROOT): EventHandle {
	const temporary = root === ":memory:"
	if (temporary) root = mkdtempSync(join(tmpdir(), "clara-events-"))
	const files = new EventFileStore(root)
	const outbox = new EventOutbox(files)
	const publicItem = (record: EventRecord): EventItem => {
		const { revision: _, createdAt: __, updatedAt: ___, ...item } = record
		return structuredClone(item)
	}
	const get = (id: number) => files.get(id)
	function changed(): void {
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
					calendarId: "clara",
					title: item.title,
					description: item.description,
					allDay: item.allDay,
					at: item.at,
					duration: item.duration,
					location: typeof item.metadata.location === "string" ? item.metadata.location : null,
					source: "core",
				},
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

	return {
		files,
		outbox,
		close() {
			if (temporary) rmSync(root, { recursive: true, force: true })
		},
		async createItem(input, context) {
			const normalized = await normalizeEventInput(input)
			const now = Date.now()
			// Reserve the ID before publishing a recoverable logical change.
			const id = files.allocate()
			const item: EventRecord = { ...normalized, id, createdAt: now, updatedAt: now, revision: 0 }
			const event = mutation(item, "created", now, context)
			files.commit([item], [], [event])
			changed()
			return publicItem(item)
		},
		async updateItem(id, patch, context) {
			for (;;) {
				files.prepareMutation()
				const current = get(id)
				if (!current) return null
				if (context?.expectedRevision !== undefined && current.revision !== context.expectedRevision)
					return null
				const normalized = await normalizeEventInput({
					...current,
					...patch,
					title: Object.hasOwn(patch, "title") ? (patch.title ?? "") : current.title,
					description: Object.hasOwn(patch, "description") ? (patch.description ?? "") : current.description,
					allDay: Object.hasOwn(patch, "allDay") ? patch.allDay : current.allDay,
					metadata: Object.hasOwn(patch, "metadata") ? patch.metadata : current.metadata,
					at: Object.hasOwn(patch, "at") ? patch.at! : current.at,
					duration: Object.hasOwn(patch, "duration") ? patch.duration : current.duration,
					recurrence: Object.hasOwn(patch, "recurrence") ? patch.recurrence : current.recurrence,
				})
				files.prepareMutation()
				if (get(id)?.revision !== current.revision) continue
				const now = Date.now()
				const item: EventRecord = {
					...normalized,
					id: current.id,
					createdAt: current.createdAt,
					revision: current.revision + 1,
					updatedAt: now,
				}
				files.commit([item], [], [mutation(item, "updated", now, context)])
				changed()
				return publicItem(item)
			}
		},
		deleteItem(id, context) {
			files.prepareMutation()
			const current = get(id)
			if (!current) return false
			if (context?.expectedRevision !== undefined && current.revision !== context.expectedRevision) return false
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
		async queryOccurrences(input) {
			const snapshot = queryItemsResult({ query: input.query })
			const result = await queryEventOccurrences(snapshot.items, input)
			const warnings = [...snapshot.warnings, ...(result.warnings ?? [])]
			return { ...result, ...(warnings.length ? { warnings } : {}) }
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
