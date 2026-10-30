import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { queryStoredCalendarEntries } from "$lib/server/calendar/entries"
import { calendarConfig } from "$lib/server/events/engine"

export async function GET({ url, request }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	const range = calendarRange(url)
	const result = await queryStoredCalendarEntries({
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
		warnings: result.warnings ?? [],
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
