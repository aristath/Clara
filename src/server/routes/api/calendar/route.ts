import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { queryCalendarEntries } from "$lib/server/calendar/entries"
import { calendarConfig } from "$lib/server/events/engine"
import { getEventHandle } from "$lib/server/events/store"
import { getTodoHandle } from "$lib/server/todos/store"

export async function GET({ url, request }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	const range = calendarRange(url)
	const events = getEventHandle().queryItemsResult({ query })
	const todos = getTodoHandle().queryItemsResult()
	const result = await queryCalendarEntries(events.items, todos.items, {
		query,
		from: range?.from ?? -8_640_000_000_000_000,
		to: range?.to ?? 8_640_000_000_000_000,
		anchorOnly: !range,
		cursor: url.searchParams.get("cursor") ?? undefined,
		signal: request.signal,
	})
	return json({
		...result,
		timeZone: calendarConfig().timeZone,
		warnings: [...events.warnings, ...todos.warnings, ...(result.warnings ?? [])],
	})
}

function calendarRange(url: URL): { from: number | string; to: number | string } | null {
	const rawFrom = url.searchParams.get("from")
	const rawTo = url.searchParams.get("to")
	if (rawFrom === null && rawTo === null) return null
	if (rawFrom === null || rawTo === null) error(400, "calendar range requires both from and to")
	const from = /^[-+]?\d+$/.test(rawFrom) ? Number(rawFrom) : rawFrom
	const to = /^[-+]?\d+$/.test(rawTo) ? Number(rawTo) : rawTo
	if (
		[from, to].some((value) => typeof value === "number" && !Number.isSafeInteger(value)) ||
		(typeof from === "number" && typeof to === "number" && to <= from)
	) {
		error(400, "invalid calendar range")
	}
	return { from, to }
}
