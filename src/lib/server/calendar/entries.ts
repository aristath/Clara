import type { CalendarEntry, EventDateParts } from "@clara/shared"
import { eventStartEpochMs, type EventItem, type EventOccurrence } from "$lib/server/events/store"
import type { TodoItem } from "$lib/server/todos/store"

interface CalendarEntryRange {
	fromMs: number
	toMs: number
}

function dateParts(value: Record<string, unknown>): EventDateParts {
	return {
		year: value.year as number,
		month: value.month as number,
		day: value.day as number,
		...(typeof value.hour === "number" ? { hour: value.hour } : {}),
		...(typeof value.minute === "number" ? { minute: value.minute } : {}),
		...(typeof value.second === "number" ? { second: value.second } : {}),
		...(typeof value.timeZone === "string" ? { timeZone: value.timeZone } : {}),
	}
}

export function calendarEntries(
	events: (EventItem | EventOccurrence)[],
	todos: TodoItem[],
	range?: CalendarEntryRange,
): CalendarEntry[] {
	const todoById = new Map(todos.map((todo) => [todo.id, todo]))
	const eventEntries: CalendarEntry[] = events.map((event) => {
		const occurrence = "itemId" in event
		const sourceId = occurrence ? event.itemId : event.id
		const recurring = occurrence ? event.recurring : event.recurrence !== null
		return {
			id: recurring ? `event:${sourceId}:${dateKey(event.at)}` : `event:${sourceId}`,
			kind: "event",
			sourceId,
			title: event.title,
			description: event.description,
			allDay: event.allDay,
			at: dateParts(event.at),
			...(occurrence ? { seriesAt: dateParts(event.seriesAt) } : {}),
			duration: event.duration,
			metadata: event.metadata,
			recurrence: event.recurrence,
			recurring,
			done: false,
			blocked: false,
			priority: null,
			tags: [],
		}
	})
	const todoEntries: CalendarEntry[] = todos.flatMap((todo) =>
		todo.dueAt && inRange(todo.dueAt, range)
			? [
					{
						id: `todo:${todo.id}`,
						kind: "todo" as const,
						sourceId: todo.id,
						title: todo.title,
						description: todo.description,
						allDay: todo.dueAt.hour === undefined,
						at: todo.dueAt,
						duration: "PT0S",
						metadata: todo.metadata,
						recurrence: null,
						recurring: false,
						done: todo.done,
						blocked: !todo.done && todo.dependencyIds.some((id) => !todoById.get(id)?.done),
						priority: todo.priority,
						tags: todo.tags,
					},
				]
			: [],
	)
	return [...eventEntries, ...todoEntries].sort(compareCalendarEntries)
}

function inRange(at: EventDateParts, range: CalendarEntryRange | undefined): boolean {
	if (!range) return true
	const epoch = eventStartEpochMs(at as unknown as Record<string, unknown>)
	return epoch >= range.fromMs && epoch < range.toMs
}

function dateKey(at: Record<string, unknown>): string {
	return [at.year, at.month, at.day, at.hour ?? 0, at.minute ?? 0, at.second ?? 0, at.timeZone ?? ""].join("-")
}

function compareCalendarEntries(a: CalendarEntry, b: CalendarEntry): number {
	return (
		a.at.year - b.at.year ||
		a.at.month - b.at.month ||
		a.at.day - b.at.day ||
		(a.at.hour ?? 0) - (b.at.hour ?? 0) ||
		(a.at.minute ?? 0) - (b.at.minute ?? 0) ||
		a.kind.localeCompare(b.kind) ||
		a.sourceId - b.sourceId
	)
}
