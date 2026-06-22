import { getEventHandle, type EventHandle, type EventOccurrence, type JsonObject } from "./store"

const EVENT_CONTEXT_DAYS = 14
const MAX_PAST_OCCURRENCES = 10
const MAX_UPCOMING_OCCURRENCES = 10
const DAY_MS = 24 * 60 * 60 * 1000

interface EventContextOptions {
	eventHandle?: EventHandle
	now?: number
	includePast?: boolean
	includeUpcoming?: boolean
}

export function formatEventContext(options: EventContextOptions = {}): string | null {
	const event = options.eventHandle ?? getEventHandle()
	const now = options.now ?? Date.now()
	const window = eventContextWindow(now)
	const occurrences = event.listOccurrences({
		from: dateObjectFromLocalMs(window.from),
		to: dateObjectFromLocalMs(window.to),
	})
	const sections = contextOccurrenceSections(occurrences, now, {
		includePast: options.includePast ?? true,
		includeUpcoming: options.includeUpcoming ?? true,
	})
	if (!sections.length) return null

	return ["# Events", "Nearest past and upcoming events within two weeks.", "", ...sections].join("\n")
}

function eventContextWindow(now: number): { from: number; to: number } {
	return {
		from: now - EVENT_CONTEXT_DAYS * DAY_MS,
		to: now + EVENT_CONTEXT_DAYS * DAY_MS,
	}
}

function contextOccurrenceSections(
	occurrences: EventOccurrence[],
	now: number,
	options: { includePast: boolean; includeUpcoming: boolean },
): string[] {
	const past = options.includePast
		? occurrences
				.filter((occurrence) => occurrenceStartMs(occurrence) < now)
				.sort((a, b) => occurrenceStartMs(b) - occurrenceStartMs(a) || a.itemId - b.itemId)
				.slice(0, MAX_PAST_OCCURRENCES)
		: []
	const upcoming = options.includeUpcoming
		? occurrences
				.filter((occurrence) => occurrenceStartMs(occurrence) >= now)
				.sort((a, b) => occurrenceStartMs(a) - occurrenceStartMs(b) || a.itemId - b.itemId)
				.slice(0, MAX_UPCOMING_OCCURRENCES)
		: []
	const sections: string[] = []
	if (past.length) sections.push("Past:", ...past.map(formatOccurrenceLine))
	if (past.length && upcoming.length) sections.push("")
	if (upcoming.length) sections.push("Upcoming:", ...upcoming.map(formatOccurrenceLine))
	return sections
}

function formatOccurrenceLine(occurrence: EventOccurrence): string {
	const parts = [`event_id=${occurrence.itemId}`, `at=${JSON.stringify(occurrence.at)}`]
	if (occurrence.duration !== "PT0S") parts.push(`duration=${occurrence.duration}`)
	if (occurrence.allDay) parts.push("all_day=true")
	if (occurrence.recurring) parts.push("recurring=true")

	const description = occurrence.description.trim()
	const metadata = metadataSuffix(occurrence.metadata)
	const body = description ? `${occurrence.title}: ${description}` : occurrence.title
	return `- (${parts.join(" ")}) ${body}${metadata}`
}

function metadataSuffix(metadata: JsonObject): string {
	return Object.keys(metadata).length ? ` metadata=${JSON.stringify(metadata)}` : ""
}

function dateObjectFromLocalMs(ms: number): JsonObject {
	const date = new Date(ms)
	return {
		year: date.getFullYear(),
		month: date.getMonth() + 1,
		day: date.getDate(),
		hour: date.getHours(),
		minute: date.getMinutes(),
		second: date.getSeconds(),
		millisecond: date.getMilliseconds(),
	}
}

function occurrenceStartMs(occurrence: EventOccurrence): number {
	const at = occurrence.at
	return new Date(
		requiredInteger(at.year, "at.year"),
		requiredInteger(at.month, "at.month") - 1,
		requiredInteger(at.day, "at.day"),
		integerOrZero(at.hour),
		integerOrZero(at.minute),
		integerOrZero(at.second),
		integerOrZero(at.millisecond),
	).getTime()
}

function requiredInteger(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`${field} must be an integer`)
	return value
}

function integerOrZero(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) ? value : 0
}
