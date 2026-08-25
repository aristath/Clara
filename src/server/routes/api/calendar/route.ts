import { json, type RequestEvent } from "$lib/server/http-kit"
import { calendarEntries } from "$lib/server/calendar/entries"
import { getEventHandle } from "$lib/server/events/store"
import { getTodoHandle } from "$lib/server/todos/store"

export function GET({ url }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	return json({
		entries: calendarEntries(getEventHandle().queryItems({ query }), getTodoHandle().queryItems({ query })),
	})
}
