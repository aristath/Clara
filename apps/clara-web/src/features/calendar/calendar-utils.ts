import type { CalendarEntry, CalendarAnchor, EventDateParts } from "@clara/shared"
import { DATE_LOCALE } from "../../format"
export { DATE_LOCALE } from "../../format"
import { dateInputParts, dateInputValue } from "./date-input"

export const DAY_MS = 24 * 60 * 60 * 1000
// Dates below encode wall parts already normalized by Go. UTC keeps the
// browser's own DST rules out of display and editor arithmetic.
const TIME_FORMAT = new Intl.DateTimeFormat(DATE_LOCALE, { timeZone: "UTC", hour: "2-digit", minute: "2-digit" })

export function calendarWindow(): { from: string; to: string } {
	const now = new Date()
	return {
		from: dateKey(new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth(), now.getUTCDate()))),
		to: dateKey(new Date(Date.UTC(now.getUTCFullYear() + 2, now.getUTCMonth(), now.getUTCDate()))),
	}
}

export function metadataString(metadata: Record<string, unknown>, field: string): string {
	return typeof metadata[field] === "string" ? metadata[field] : ""
}

export function metadataNumber(metadata: Record<string, unknown>, field: string): number | null {
	return typeof metadata[field] === "number" && Number.isFinite(metadata[field]) ? metadata[field] : null
}

export function eventMetadataPayload(
	metadata: Record<string, unknown>,
	location: string,
	reminderInput: string,
): Record<string, unknown> {
	const next = { ...metadata }
	delete next.location
	delete next.reminderMinutesBefore
	if (location.trim()) next.location = location.trim()
	if (reminderInput !== "off") next.reminderMinutesBefore = Number(reminderInput)
	return next
}

export function pad(value: number): string {
	return String(value).padStart(2, "0")
}

export function atToDateInput(at: CalendarAnchor): string {
	return `${String(at.year ?? 2000).padStart(4, "0")}-${pad(at.month)}-${pad(at.day)}`
}

export function atToInput(at: CalendarAnchor, allDay = false): string {
	const date = atToDateInput(at)
	return allDay ? date : dateInputValue({ ...at, year: at.year ?? 2000 })
}

export function dateToInput(date: Date, allDay: boolean): string {
	const datePart = `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
	return allDay ? datePart : `${datePart}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
}

export function inputToAt(value: string, allDay: boolean): EventDateParts | null {
	if (allDay) {
		const match = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2})?$/.exec(value)
		if (!match) return null
		return { year: +match[1], month: +match[2], day: +match[3] }
	}
	return dateInputParts(value)
}

export function inputToDate(value: string, allDay: boolean): Date | null {
	const at = inputToAt(value, allDay)
	return at ? dateFromAt(at) : null
}

export function dateFromAt(at: EventDateParts): Date {
	const date = new Date(0)
	date.setUTCFullYear(at.year, at.month - 1, at.day)
	date.setUTCHours(at.hour ?? 0, at.minute ?? 0, at.second ?? 0, at.millisecond ?? 0)
	return date
}

export function dateKey(date: Date): string {
	return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`
}

export function addHours(date: Date, hours: number): Date {
	const copy = new Date(date)
	copy.setUTCHours(copy.getUTCHours() + hours)
	return copy
}

export function isSameDay(a: Date, b: Date): boolean {
	return dateKey(a) === dateKey(b)
}

export function eventEndExclusive(event: CalendarEntry): Date {
	return dateFromAt(event.endAt)
}

export function eventVisibleEndDate(event: CalendarEntry): Date {
	const start = dateFromAt(event.at)
	const end = eventEndExclusive(event)
	if (end.getTime() <= start.getTime()) return start
	return new Date(end.getTime() - 1)
}

export function eventSpansMultipleDays(event: CalendarEntry): boolean {
	return !isSameDay(dateFromAt(event.at), eventVisibleEndDate(event))
}

export function defaultEndInputForStart(value: string, allDay: boolean): string {
	const start = inputToDate(value, allDay)
	if (!start) return ""
	return dateToInput(allDay ? start : addHours(start, 1), allDay)
}

export function formatEventRange(event: CalendarEntry): string {
	const start = dateFromAt(event.at)
	const end = eventEndExclusive(event)
	const visibleEnd = eventVisibleEndDate(event)
	if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return atToInput(event.at, event.allDay)

	const dayFmt = { timeZone: "UTC", weekday: "short", year: "numeric", month: "short", day: "numeric" } as const
	if (event.allDay) {
		const startLabel = start.toLocaleDateString(DATE_LOCALE, dayFmt)
		const endLabel = visibleEnd.toLocaleDateString(DATE_LOCALE, dayFmt)
		return isSameDay(start, visibleEnd) ? startLabel : `${startLabel} - ${endLabel}`
	}
	const startDay = start.toLocaleDateString(DATE_LOCALE, dayFmt)
	if (end.getTime() === start.getTime()) return `${startDay}, ${TIME_FORMAT.format(start)}`
	if (isSameDay(start, end)) return `${startDay}, ${TIME_FORMAT.format(start)} - ${TIME_FORMAT.format(end)}`
	const endDay = end.toLocaleDateString(DATE_LOCALE, dayFmt)
	return `${startDay}, ${TIME_FORMAT.format(start)} - ${endDay}, ${TIME_FORMAT.format(end)}`
}

export function formatAgendaTime(event: CalendarEntry): string {
	const start = dateFromAt(event.at)
	const end = eventEndExclusive(event)
	if (event.allDay) return eventSpansMultipleDays(event) ? formatEventRange(event) : "All day"
	if (!isSameDay(start, end)) return formatEventRange(event)
	const range =
		end.getTime() === start.getTime()
			? TIME_FORMAT.format(start)
			: `${TIME_FORMAT.format(start)} – ${TIME_FORMAT.format(end)}`
	return range
}

export function reminderLabel(minutes: number): string {
	if (minutes === 0) return "Reminder at start"
	if (minutes === 60) return "Reminder 1 hour before"
	if (minutes === 1440) return "Reminder 1 day before"
	return `Reminder ${minutes} minutes before`
}

export function groupEventsByStartDay(events: CalendarEntry[]): [string, CalendarEntry[]][] {
	const grouped = new Map<string, CalendarEntry[]>()
	for (const event of events) {
		const key = dateKey(dateFromAt(event.at))
		grouped.set(key, [...(grouped.get(key) ?? []), event])
	}
	return Array.from(grouped.entries())
}
