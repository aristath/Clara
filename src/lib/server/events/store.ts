import { agendaCalendarQuery } from "../core/agenda-engine"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { notifyWakeListeners } from "../automations/event-outbox"
import { eventQuery, eventQueryAsync } from "./storage-engine"
import { EventOutbox } from "./outbox"
import type { EventRecord } from "./records"
import {
	type EventItem,
	type EventItemInput,
	type EventItemPatch,
	type EventMutationContext,
	type EventOccurrenceQueryResult,
	type DateInput,
} from "./model"
export * from "./model"

export interface EventHandle {
	readonly files: {
		readonly root: string
		readonly handle: string
		get(id: number): EventRecord | null
		deletedAt(id: number): number | null
	}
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

const EVENT_ROOT = join(CLARA_DIR, "shared", "events")
export function notifyEventChange(): void {
	requestAutomationScheduleRefresh()
	queueMicrotask(notifyWakeListeners)
}
export function createEventStore(root = EVENT_ROOT): EventHandle {
	const temporary = root === ":memory:"
	if (temporary) root = mkdtempSync(join(tmpdir(), "clara-events-"))
	const handle = randomUUID()
	const query = <T>(request: Record<string, unknown>) => eventQuery<T>({ directory: root, handle, ...request })
	const queryAsync = <T>(request: Record<string, unknown>) =>
		eventQueryAsync<T>({ directory: root, handle, ...request })
	function changed<T>(result: T): T {
		if (result) {
			notifyEventChange()
		}
		return result
	}
	const queryItemsResult = (options: { query?: string }) =>
		query<{ items: EventItem[]; warnings: string[] }>({ op: "queryResult", options })
	return {
		files: {
			root,
			handle,
			get: (id) => query({ op: "record", id }),
			deletedAt: (id) => query({ op: "deletedAt", id }),
		},
		outbox: new EventOutbox(root, handle),
		close() {
			query({ op: "close" })
			if (temporary) rmSync(root, { recursive: true, force: true })
		},
		async createItem(input, context) {
			return changed(await queryAsync<EventItem>({ op: "create", input, context }))
		},
		async updateItem(id, patch, context) {
			const supplied = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value ?? null]))
			return changed(await queryAsync<EventItem | null>({ op: "update", id, patch: supplied, context }))
		},
		deleteItem: (id, context) => changed(query<boolean>({ op: "delete", id, context })),
		getItem: (id) => query({ op: "get", id }),
		queryItems: (options) => query({ op: "query", options }),
		queryItemsResult,
		snapshotItems: () => query({ op: "snapshot" }),
		async queryOccurrences(input) {
			const { signal, ...options } = input
			return agendaCalendarQuery<EventOccurrenceQueryResult>(
				{ op: "occurrences", eventsDirectory: root, eventHandle: handle, ...options },
				signal,
			)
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
