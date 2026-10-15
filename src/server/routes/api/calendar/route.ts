import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { calendarEntries } from "$lib/server/calendar/entries"
import { getEventHandle } from "$lib/server/events/store"
import { getTodoHandle } from "$lib/server/todos/store"

export function GET({ url }: RequestEvent) {
	const query = url.searchParams.get("q") ?? undefined
	const range = calendarRange(url)
	if (range) {
		const result = getEventHandle().queryOccurrences({
			query,
			from: epochDateParts(range.fromMs),
			to: epochDateParts(range.toMs),
			limit: CALENDAR_OCCURRENCE_LIMIT,
		})
		return json({
			entries: calendarEntries(result.occurrences, getTodoHandle().queryItems({ query }), range),
			truncated: result.truncated,
			...(result.warnings?.length ? { warnings: result.warnings } : {}),
		})
	}
	const result = getEventHandle().queryItemsResult({ query })
	return json({
		entries: calendarEntries(result.items, getTodoHandle().queryItems({ query })),
		...(result.warnings.length ? { warnings: result.warnings } : {}),
		truncated: false,
	})
}

function calendarRange(url: URL): { fromMs: number; toMs: number } | null {
	const rawFrom = url.searchParams.get("from")
	const rawTo = url.searchParams.get("to")
	if (rawFrom === null && rawTo === null) return null
	if (rawFrom === null || rawTo === null) error(400, "calendar range requires both from and to")
	const fromMs = Number(rawFrom)
	const toMs = Number(rawTo)
	if (!Number.isSafeInteger(fromMs) || !Number.isSafeInteger(toMs) || toMs <= fromMs) {
		error(400, "invalid calendar range")
	}
	if (toMs - fromMs > MAX_CALENDAR_RANGE_MS) error(400, "calendar range is too large")
	return { fromMs, toMs }
}

function epochDateParts(epochMs: number): Record<string, unknown> {
	const value = new Date(epochMs)
	return {
		year: value.getUTCFullYear(),
		month: value.getUTCMonth() + 1,
		day: value.getUTCDate(),
		hour: value.getUTCHours(),
		minute: value.getUTCMinutes(),
		second: value.getUTCSeconds(),
		timeZone: "UTC",
	}
}

const CALENDAR_OCCURRENCE_LIMIT = 20_000
const MAX_CALENDAR_RANGE_MS = 5 * 366 * 24 * 60 * 60 * 1_000
