import type { CalendarEntry, EventDateParts } from "@clara/shared"
import type { EventItem } from "$lib/server/events/store"
import type { TodoItem } from "$lib/server/todos/store"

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

export function calendarEntries(events: EventItem[], todos: TodoItem[]): CalendarEntry[] {
	const todoById = new Map(todos.map((todo) => [todo.id, todo]))
	const eventEntries: CalendarEntry[] = events.map((event) => ({
		id: `event:${event.id}`,
		kind: "event",
		sourceId: event.id,
		title: event.title,
		description: event.description,
		allDay: event.allDay,
		at: dateParts(event.at),
		duration: event.duration,
		metadata: event.metadata,
		recurrence: event.recurrence,
		done: false,
		blocked: false,
		priority: null,
		tags: [],
	}))
	const todoEntries: CalendarEntry[] = todos.flatMap((todo) =>
		todo.dueAt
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
