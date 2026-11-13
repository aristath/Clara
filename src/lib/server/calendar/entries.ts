import type { CalendarEntry } from "../../../../apps/clara-ui/src/browser/index.js"
import type { OccurrenceQuery } from "../events/store"
import { agendaCalendarQuery } from "../core/agenda-engine"
import { getEventHandle } from "../events/store"
import { getTodoHandle } from "../todos/store"

interface EntryPage {
	entries: CalendarEntry[]
	truncated: boolean
	nextCursor: string | null
	warnings?: string[]
}
export function queryStoredCalendarEntries(input: OccurrenceQuery & { query?: string }): Promise<EntryPage> {
	const events = getEventHandle(),
		todos = getTodoHandle()
	const { signal, ...options } = input
	return agendaCalendarQuery<EntryPage>(
		{
			op: "entries",
			eventsDirectory: events.files.root,
			eventHandle: events.files.handle,
			todosDirectory: todos.root,
			...options,
		},
		signal,
	)
}
