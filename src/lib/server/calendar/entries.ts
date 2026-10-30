import type { CalendarEntry, EventDateParts } from "@clara/shared"
import { queryEventOccurrences, type EventItem, type EventOccurrence, type OccurrenceQuery } from "../events/store"
import { filterItemsByQuery, type TodoItem } from "../todos/store"

/** Events and due todos share one ordered stream and one continuation cursor. */
export async function queryCalendarEntries(
	events: EventItem[],
	todos: TodoItem[],
	input: OccurrenceQuery & { query?: string },
) {
	const dated = todos.filter((todo) => todo.dueAt)
	const due = input.query ? filterItemsByQuery(dated, input.query) : dated
	const sources = [
		...events,
		...due.map((todo) => ({
			kind: "todo",
			id: todo.id,
			title: todo.title,
			description: todo.description,
			at: todo.dueAt!,
			allDay: todo.dueAt!.hour === undefined,
			duration: "PT0S",
			metadata: todo.metadata,
			recurrence: null,
		})),
	]
	const result = await queryEventOccurrences(sources, input)
	const { occurrences, ...page } = result
	return { ...page, entries: calendarEntries(occurrences, todos) }
}

/** Projection only; all scheduling and paging happen in Go. */
export function calendarEntries(occurrences: EventOccurrence[], todos: TodoItem[]): CalendarEntry[] {
	const todoById = new Map(todos.map((todo) => [todo.id, todo]))
	return occurrences.map((row) => {
		const todo = row.kind === "todo" ? todoById.get(row.itemId) : undefined
		const kind = todo ? "todo" : "event"
		return {
			id: todo
				? `todo:${row.itemId}`
				: row.recurring
					? `event:${row.itemId}:${row.originalStartEpochMs}`
					: `event:${row.itemId}`,
			kind,
			sourceId: row.itemId,
			title: row.title,
			description: row.description,
			allDay: row.allDay,
			at: row.at as unknown as EventDateParts,
			endAt: row.endAt as unknown as EventDateParts,
			startEpochMs: row.startEpochMs,
			endEpochMs: row.endEpochMs,
			originalStartEpochMs: row.originalStartEpochMs,
			...(!todo
				? { seriesAt: row.seriesAt as unknown as EventDateParts, isException: row.isException === true }
				: {}),
			duration: row.duration,
			metadata: row.metadata,
			recurrence: row.recurrence,
			recurring: row.recurring,
			done: todo?.done ?? false,
			blocked: todo ? !todo.done && todo.dependencyIds.some((id) => !todoById.get(id)?.done) : false,
			priority: todo?.priority ?? null,
			tags: todo?.tags ?? [],
		}
	})
}
