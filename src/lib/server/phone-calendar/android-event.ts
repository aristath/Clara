import { createHash } from "node:crypto"
import { canonicalJsonLoose } from "@clara/pipe"
import type { EventItem, JsonObject, RecurrenceRule } from "$lib/server/events/store"
import { eventEndEpochMs, eventStartEpochMs } from "$lib/server/events/store"

export interface PhoneCalendarAttendee {
	name: string | null
	email: string | null
	status: number
	relationship: number
	type: number
	identity: string | null
	identity_namespace: string | null
}

export interface PhoneCalendarReminder {
	minutes: number
	method: number
}

export interface PhoneCalendarEvent {
	schema_version: 1
	provider_event_id: string
	sync_id: string | null
	title: string
	description: string
	location: string | null
	all_day: boolean
	dtstart: number
	dtend: number | null
	duration: string | null
	event_time_zone: string | null
	end_time_zone: string | null
	rrule: string | null
	rdate: string | null
	exrule: string | null
	exdate: string | null
	availability: number
	access_level: number
	status: number
	organizer: string | null
	guests_can_modify: boolean
	guests_can_invite_others: boolean
	guests_can_see_guests: boolean
	original_id: string | null
	original_sync_id: string | null
	original_instance_time: number | null
	original_all_day: boolean | null
	custom_app_package: string | null
	custom_app_uri: string | null
	conference_uri: string | null
	event_color: number | null
	attendees: PhoneCalendarAttendee[]
	reminders: PhoneCalendarReminder[]
	extended: JsonObject
}

const MAX_ID = 256
const MAX_SHORT = 2_000
const MAX_LONG = 100_000
const MAX_ATTENDEES = 500
const MAX_REMINDERS = 100
const MAX_EXTENDED_JSON = 200_000

export function normalizePhoneCalendarEvent(value: unknown): PhoneCalendarEvent {
	const row = record(value, "calendar_event")
	if (row.schema_version !== 1) throw new Error("calendar_event_schema_invalid")
	const dtstart = integer(row.dtstart, "calendar_event_dtstart", 0)
	const dtend = nullableInteger(row.dtend, "calendar_event_dtend", 0)
	if (dtend !== null && dtend < dtstart) throw new Error("calendar_event_range_invalid")
	const attendees = array(row.attendees, "calendar_event_attendees", MAX_ATTENDEES).map((entry) => {
		const attendee = record(entry, "calendar_event_attendee")
		return {
			name: nullableText(attendee.name, "calendar_event_attendee_name", MAX_SHORT),
			email: nullableText(attendee.email, "calendar_event_attendee_email", MAX_SHORT),
			status: integer(attendee.status, "calendar_event_attendee_status", 0, 1_000),
			relationship: integer(attendee.relationship, "calendar_event_attendee_relationship", 0, 1_000),
			type: integer(attendee.type, "calendar_event_attendee_type", 0, 1_000),
			identity: nullableText(attendee.identity, "calendar_event_attendee_identity", MAX_SHORT),
			identity_namespace: nullableText(
				attendee.identity_namespace,
				"calendar_event_attendee_identity_namespace",
				MAX_SHORT,
			),
		}
	})
	const reminders = array(row.reminders, "calendar_event_reminders", MAX_REMINDERS).map((entry) => {
		const reminder = record(entry, "calendar_event_reminder")
		return {
			minutes: integer(reminder.minutes, "calendar_event_reminder_minutes", 0, 525_600),
			method: integer(reminder.method, "calendar_event_reminder_method", 0, 1_000),
		}
	})
	const extended = row.extended === undefined ? {} : record(row.extended, "calendar_event_extended")
	if (JSON.stringify(extended).length > MAX_EXTENDED_JSON) throw new Error("calendar_event_extended_too_large")

	return {
		schema_version: 1,
		provider_event_id: text(row.provider_event_id, "calendar_provider_event_id", MAX_ID),
		sync_id: nullableText(row.sync_id, "calendar_sync_id", MAX_ID),
		title: optionalText(row.title, "calendar_event_title", MAX_SHORT),
		description: optionalText(row.description, "calendar_event_description", MAX_LONG),
		location: nullableText(row.location, "calendar_event_location", MAX_LONG),
		all_day: row.all_day === true,
		dtstart,
		dtend,
		duration: nullableText(row.duration, "calendar_event_duration", 100),
		event_time_zone: nullableText(row.event_time_zone, "calendar_event_time_zone", 200),
		end_time_zone: nullableText(row.end_time_zone, "calendar_event_end_time_zone", 200),
		rrule: nullableText(row.rrule, "calendar_event_rrule", MAX_LONG),
		rdate: nullableText(row.rdate, "calendar_event_rdate", MAX_LONG),
		exrule: nullableText(row.exrule, "calendar_event_exrule", MAX_LONG),
		exdate: nullableText(row.exdate, "calendar_event_exdate", MAX_LONG),
		availability: integer(row.availability, "calendar_event_availability", 0, 1_000),
		access_level: integer(row.access_level, "calendar_event_access_level", 0, 1_000),
		status: integer(row.status, "calendar_event_status", 0, 1_000),
		organizer: nullableText(row.organizer, "calendar_event_organizer", MAX_SHORT),
		guests_can_modify: row.guests_can_modify === true,
		guests_can_invite_others: row.guests_can_invite_others === true,
		guests_can_see_guests: row.guests_can_see_guests === true,
		original_id: nullableText(row.original_id, "calendar_event_original_id", MAX_ID),
		original_sync_id: nullableText(row.original_sync_id, "calendar_event_original_sync_id", MAX_ID),
		original_instance_time: nullableInteger(row.original_instance_time, "calendar_event_original_time", 0),
		original_all_day: typeof row.original_all_day === "boolean" ? row.original_all_day : null,
		custom_app_package: nullableText(row.custom_app_package, "calendar_event_custom_package", MAX_SHORT),
		custom_app_uri: nullableText(row.custom_app_uri, "calendar_event_custom_uri", MAX_LONG),
		conference_uri: nullableText(row.conference_uri, "calendar_event_conference_uri", MAX_LONG),
		event_color: nullableInteger(row.event_color, "calendar_event_color", -2_147_483_648, 2_147_483_647),
		attendees,
		reminders,
		extended,
	}
}

export function phoneCalendarEventEtag(event: PhoneCalendarEvent): string {
	return createHash("sha256").update(canonicalJsonLoose(event)).digest("hex")
}

export function claraEventEtag(event: EventItem): string {
	return createHash("sha256")
		.update(
			canonicalJsonLoose({
				title: event.title,
				description: event.description,
				allDay: event.allDay,
				metadata: event.metadata,
				at: event.at,
				duration: event.duration,
				recurrence: event.recurrence,
			}),
		)
		.digest("hex")
}

export function phoneCalendarEventToClaraInput(
	event: PhoneCalendarEvent,
	current?: EventItem,
	sourceNamespace = "android",
): {
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	duration: string
	recurrence: RecurrenceRule | null
} {
	const at = epochToClaraDate(event.dtstart, event.all_day, event.event_time_zone)
	const recurrence = androidRRuleToClara(event.rrule)
	const duration =
		event.duration ?? millisecondsToDuration(Math.max(0, (event.dtend ?? event.dtstart) - event.dtstart))
	const { recurrenceSetDisabled: _, calendarRemindersDisabled: __, ...existingMetadata } = current?.metadata ?? {}
	return {
		title: event.title.trim() || "Untitled event",
		description: event.description,
		allDay: event.all_day,
		at,
		duration,
		recurrence,
		metadata: {
			...existingMetadata,
			...(event.location ? { location: event.location } : {}),
			...(event.reminders[0] ? { reminderMinutesBefore: event.reminders[0].minutes } : {}),
			androidCalendar: event,
			recurrenceSet: phoneCalendarRecurrenceSet(event, sourceNamespace),
			provenance: { source: "android_calendar", untrusted: true },
		},
	}
}

export function claraEventToPhoneCalendarEvent(
	event: EventItem,
	base: PhoneCalendarEvent | null,
	providerEventId = base?.provider_event_id ?? "pending",
): PhoneCalendarEvent {
	const androidMetadata = recordOrEmpty(event.metadata.androidCalendar)
	const source =
		base ?? normalizePhoneCalendarEvent({ ...emptyPhoneCalendarEvent(providerEventId), ...androidMetadata })
	const location = typeof event.metadata.location === "string" ? event.metadata.location : source.location
	const reminder = safeInteger(event.metadata.reminderMinutesBefore)
	const remindersDisabled = event.metadata.calendarRemindersDisabled === true
	const sourceReminder = source.reminders[0]?.minutes ?? null
	const reminders = remindersDisabled
		? []
		: reminder === null || reminder === sourceReminder
			? source.reminders
			: [{ minutes: Math.max(0, reminder), method: source.reminders[0]?.method ?? 1 }]
	const sourceAt = epochToClaraDate(source.dtstart, source.all_day, source.event_time_zone)
	const sourceDuration =
		source.duration ?? millisecondsToDuration(Math.max(0, (source.dtend ?? source.dtstart) - source.dtstart))
	const timingUnchanged =
		event.allDay === source.all_day &&
		canonicalJsonLoose(event.at) === canonicalJsonLoose(sourceAt) &&
		event.duration === sourceDuration
	const start = timingUnchanged ? source.dtstart : event.allDay ? allDayEpoch(event.at) : eventStartEpochMs(event.at)
	const calculatedEnd = eventEndEpochMs(event)
	const end = timingUnchanged
		? source.dtend
		: event.allDay && calculatedEnd <= start
			? start + 24 * 60 * 60 * 1_000
			: calculatedEnd
	const sourceRecurrence = androidRRulesToClara(source.rrule)[0] ?? null
	const recurrenceUnchanged =
		event.metadata.recurrenceSetDisabled !== true &&
		canonicalJsonLoose(event.recurrence) === canonicalJsonLoose(sourceRecurrence)
	return normalizePhoneCalendarEvent({
		...source,
		provider_event_id: providerEventId,
		title: event.title,
		description: event.description,
		location,
		all_day: event.allDay,
		dtstart: start,
		dtend: end,
		duration: source.duration === null ? null : event.duration,
		event_time_zone: typeof event.at.timeZone === "string" ? event.at.timeZone : source.event_time_zone,
		rrule: claraRecurrenceToAndroid(event.recurrence),
		rdate: recurrenceUnchanged ? source.rdate : null,
		exrule: recurrenceUnchanged ? source.exrule : null,
		exdate: recurrenceUnchanged ? source.exdate : null,
		reminders,
	})
}

function allDayEpoch(at: JsonObject): number {
	const year = safeInteger(at.year)
	const month = safeInteger(at.month)
	const day = safeInteger(at.day)
	if (year === null || month === null || day === null) throw new Error("calendar_event_all_day_date_invalid")
	return Date.UTC(year, month - 1, day)
}

export interface PhoneCalendarMerge {
	merged: PhoneCalendarEvent | null
	conflictingFields: string[]
}

export function mergePhoneCalendarEvents(
	base: PhoneCalendarEvent,
	android: PhoneCalendarEvent,
	clara: PhoneCalendarEvent,
): PhoneCalendarMerge {
	const merged = { ...base } as Record<string, unknown>
	const conflicts: string[] = []
	for (const field of Object.keys(base) as (keyof PhoneCalendarEvent)[]) {
		if (field === "provider_event_id" || field === "schema_version") continue
		const baseValue = canonicalJsonLoose(base[field])
		const androidValue = canonicalJsonLoose(android[field])
		const claraValue = canonicalJsonLoose(clara[field])
		const androidChanged = androidValue !== baseValue
		const claraChanged = claraValue !== baseValue
		if (androidChanged && claraChanged && androidValue !== claraValue) conflicts.push(field)
		else if (claraChanged) merged[field] = clara[field]
		else if (androidChanged) merged[field] = android[field]
	}
	return {
		merged: conflicts.length ? null : normalizePhoneCalendarEvent(merged),
		conflictingFields: conflicts,
	}
}

export function androidRRuleToClara(value: string | null): RecurrenceRule | null {
	if (!value) return null
	const entries = new Map(
		value
			.replace(/^RRULE:/i, "")
			.split(";")
			.map((part) => part.split("=", 2))
			.filter((part): part is [string, string] => part.length === 2)
			.map(([key, item]) => [key.toUpperCase(), item]),
	)
	const frequencies = new Set(["YEARLY", "MONTHLY", "WEEKLY", "DAILY", "HOURLY", "MINUTELY", "SECONDLY"])
	const frequency = entries.get("FREQ")?.toUpperCase()
	if (!frequency || !frequencies.has(frequency)) return null
	const rule: RecurrenceRule = {
		"@type": "RecurrenceRule",
		frequency: frequency.toLowerCase() as RecurrenceRule["frequency"],
	}
	const interval = positive(entries.get("INTERVAL"))
	if (interval !== null) rule.interval = interval
	const wkst = weekday(entries.get("WKST"))
	if (wkst) rule.firstDayOfWeek = wkst
	const byDay = entries.get("BYDAY")?.split(",").map(parseNDay)
	if (byDay?.every(Boolean)) rule.byDay = byDay as NonNullable<RecurrenceRule["byDay"]>
	const byMonth = integerList(entries.get("BYMONTH"), 1, 12)
	if (byMonth) rule.byMonth = byMonth.map(String)
	const byMonthDay = integerList(entries.get("BYMONTHDAY"), -31, 31, true)
	if (byMonthDay) rule.byMonthDay = byMonthDay
	const byYearDay = integerList(entries.get("BYYEARDAY"), -366, 366, true)
	if (byYearDay) rule.byYearDay = byYearDay
	const byWeekNo = integerList(entries.get("BYWEEKNO"), -53, 53, true)
	if (byWeekNo) rule.byWeekNo = byWeekNo
	const byHour = integerList(entries.get("BYHOUR"), 0, 23)
	if (byHour) rule.byHour = byHour
	const byMinute = integerList(entries.get("BYMINUTE"), 0, 59)
	if (byMinute) rule.byMinute = byMinute
	const bySecond = integerList(entries.get("BYSECOND"), 0, 60)
	if (bySecond) rule.bySecond = bySecond
	const bySetPosition = integerList(entries.get("BYSETPOS"), -366, 366, true)
	if (bySetPosition) rule.bySetPosition = bySetPosition
	const count = positive(entries.get("COUNT"))
	if (count !== null) rule.count = count
	const until = androidUntil(entries.get("UNTIL"))
	if (until) rule.until = until
	return rule
}

export function claraRecurrenceToAndroid(rule: RecurrenceRule | null): string | null {
	if (!rule) return null
	const fields = [`FREQ=${rule.frequency.toUpperCase()}`]
	if (rule.interval !== undefined) fields.push(`INTERVAL=${rule.interval}`)
	if (rule.firstDayOfWeek) fields.push(`WKST=${rule.firstDayOfWeek.toUpperCase()}`)
	if (rule.byDay)
		fields.push(`BYDAY=${rule.byDay.map((day) => `${day.nthOfPeriod ?? ""}${day.day.toUpperCase()}`).join(",")}`)
	if (rule.byMonth) fields.push(`BYMONTH=${rule.byMonth.join(",")}`)
	for (const [name, values] of [
		["BYMONTHDAY", rule.byMonthDay],
		["BYYEARDAY", rule.byYearDay],
		["BYWEEKNO", rule.byWeekNo],
		["BYHOUR", rule.byHour],
		["BYMINUTE", rule.byMinute],
		["BYSECOND", rule.bySecond],
		["BYSETPOS", rule.bySetPosition],
	] as const) {
		if (values) fields.push(`${name}=${values.join(",")}`)
	}
	if (rule.count !== undefined) fields.push(`COUNT=${rule.count}`)
	if (rule.until) fields.push(`UNTIL=${rule.until.replaceAll("-", "").replaceAll(":", "")}`)
	return fields.join(";")
}

function epochToClaraDate(epoch: number, allDay: boolean, timeZone: string | null): JsonObject {
	const zone = allDay ? "UTC" : (timeZone ?? "UTC")
	const formatter = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	})
	const parts = new Map(formatter.formatToParts(epoch).map((part) => [part.type, part.value]))
	return {
		year: Number(parts.get("year")),
		month: Number(parts.get("month")),
		day: Number(parts.get("day")),
		...(allDay
			? {}
			: {
					hour: Number(parts.get("hour")),
					minute: Number(parts.get("minute")),
					second: Number(parts.get("second")),
				}),
		timeZone: zone,
	}
}

function millisecondsToDuration(milliseconds: number): string {
	let seconds = Math.floor(milliseconds / 1_000)
	const days = Math.floor(seconds / 86_400)
	seconds %= 86_400
	const hours = Math.floor(seconds / 3_600)
	seconds %= 3_600
	const minutes = Math.floor(seconds / 60)
	seconds %= 60
	if (!days && !hours && !minutes && !seconds) return "PT0S"
	return `P${days ? `${days}D` : ""}${hours || minutes || seconds ? `T${hours ? `${hours}H` : ""}${minutes ? `${minutes}M` : ""}${seconds ? `${seconds}S` : ""}` : ""}`
}

function emptyPhoneCalendarEvent(providerEventId: string): PhoneCalendarEvent {
	return {
		schema_version: 1,
		provider_event_id: providerEventId,
		sync_id: null,
		title: "",
		description: "",
		location: null,
		all_day: false,
		dtstart: 0,
		dtend: 0,
		duration: "PT0S",
		event_time_zone: "UTC",
		end_time_zone: null,
		rrule: null,
		rdate: null,
		exrule: null,
		exdate: null,
		availability: 0,
		access_level: 0,
		status: 1,
		organizer: null,
		guests_can_modify: false,
		guests_can_invite_others: false,
		guests_can_see_guests: false,
		original_id: null,
		original_sync_id: null,
		original_instance_time: null,
		original_all_day: null,
		custom_app_package: null,
		custom_app_uri: null,
		conference_uri: null,
		event_color: null,
		attendees: [],
		reminders: [],
		extended: {},
	}
}

function phoneCalendarRecurrenceSet(event: PhoneCalendarEvent, sourceNamespace: string): JsonObject {
	const eventIdentity = (id: string) => `${sourceNamespace}:event:${id}`
	const syncIdentity = (id: string) => `${sourceNamespace}:sync:${id}`
	return {
		"@type": "RecurrenceSet",
		sourceIds: [eventIdentity(event.provider_event_id), ...(event.sync_id ? [syncIdentity(event.sync_id)] : [])],
		rules: androidRRulesToClara(event.rrule),
		additionalDates: androidRecurrenceDates(event.rdate),
		exclusionRules: androidRRulesToClara(event.exrule),
		excludedDates: androidRecurrenceDates(event.exdate),
		...(event.original_id
			? { exceptionOf: eventIdentity(event.original_id) }
			: event.original_sync_id
				? { exceptionOf: syncIdentity(event.original_sync_id) }
				: {}),
		...(event.original_instance_time === null ? {} : { originalStart: event.original_instance_time }),
		cancelled: event.status === 2,
	}
}

function androidRRulesToClara(value: string | null): RecurrenceRule[] {
	if (!value) return []
	return value
		.split("\n")
		.map((line) => androidRRuleToClara(line.trim()))
		.filter((rule): rule is RecurrenceRule => rule !== null)
}

/** Parse CalendarProvider's `timezone;date,date` RDATE/EXDATE storage format. */
export function androidRecurrenceDates(value: string | null): number[] {
	if (!value) return []
	return value
		.split("\n")
		.flatMap((line) => {
			const separator = line.indexOf(";")
			const timeZone = separator < 0 ? "UTC" : line.slice(0, separator)
			const dates = separator < 0 ? line : line.slice(separator + 1)
			return dates.split(",").map((date) => androidRecurrenceDate(date.trim(), timeZone))
		})
		.filter((date): date is number => date !== null)
}

function androidRecurrenceDate(value: string, defaultTimeZone: string): number | null {
	const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(value)
	if (!match) return null
	const [, year, month, day, hour, minute, second, utc] = match
	return runCatchingNumber(() =>
		eventStartEpochMs({
			year: Number(year),
			month: Number(month),
			day: Number(day),
			...(hour === undefined ? {} : { hour: Number(hour), minute: Number(minute), second: Number(second) }),
			timeZone: utc ? "UTC" : defaultTimeZone,
		}),
	)
}

function runCatchingNumber(block: () => number): number | null {
	try {
		return block()
	} catch {
		return null
	}
}

function record(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field}_invalid`)
	return value as Record<string, unknown>
}

function recordOrEmpty(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {}
}

function array(value: unknown, field: string, max: number): unknown[] {
	if (value === undefined) return []
	if (!Array.isArray(value) || value.length > max) throw new Error(`${field}_invalid`)
	return value
}

function text(value: unknown, field: string, max: number): string {
	const result = optionalText(value, field, max).trim()
	if (!result) throw new Error(`${field}_required`)
	return result
}

function optionalText(value: unknown, field: string, max: number): string {
	if (value === undefined || value === null) return ""
	if (typeof value !== "string") throw new Error(`${field}_invalid`)
	if (value.length > max) throw new Error(`${field}_too_large`)
	return value
}

function nullableText(value: unknown, field: string, max: number): string | null {
	if (value === undefined || value === null) return null
	const result = optionalText(value, field, max).trim()
	return result || null
}

function integer(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
	if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
		throw new Error(`${field}_invalid`)
	return value as number
}

function nullableInteger(value: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number | null {
	return value === undefined || value === null ? null : integer(value, field, min, max)
}

function safeInteger(value: unknown): number | null {
	return Number.isSafeInteger(value) ? (value as number) : null
}

function positive(value: string | undefined): number | null {
	if (!value || !/^\d+$/.test(value)) return null
	const number = Number(value)
	return Number.isSafeInteger(number) && number > 0 ? number : null
}

function integerList(value: string | undefined, min: number, max: number, disallowZero = false): number[] | null {
	if (!value) return null
	const values = value.split(",").map(Number)
	return values.every((item) => Number.isInteger(item) && item >= min && item <= max && (!disallowZero || item !== 0))
		? values
		: null
}

function weekday(value: string | undefined): "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su" | null {
	const normalized = value?.slice(-2).toLowerCase()
	return normalized && ["mo", "tu", "we", "th", "fr", "sa", "su"].includes(normalized)
		? (normalized as "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su")
		: null
}

function parseNDay(
	value: string,
): { "@type": "NDay"; day: "mo" | "tu" | "we" | "th" | "fr" | "sa" | "su"; nthOfPeriod?: number } | null {
	const match = /^([+-]?\d+)?(MO|TU|WE|TH|FR|SA|SU)$/i.exec(value)
	if (!match) return null
	const day = weekday(match[2])!
	const nth = match[1] ? Number(match[1]) : null
	if (nth === 0 || (nth !== null && (nth < -53 || nth > 53))) return null
	return { "@type": "NDay", day, ...(nth === null ? {} : { nthOfPeriod: nth }) }
}

function androidUntil(value: string | undefined): string | null {
	if (!value) return null
	const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(value)
	if (!match) return null
	return `${match[1]}-${match[2]}-${match[3]}T${match[4] ?? "23"}:${match[5] ?? "59"}:${match[6] ?? "59"}`
}
