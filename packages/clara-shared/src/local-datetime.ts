export const LOCAL_DATETIME_FORMAT = "YYYY-MM-DD HH:mm:ss"

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
const LOCAL_DATETIME_MINUTE_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/
const LOCAL_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const LOCAL_TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/
const LEGACY_ISO_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

export interface RecoveredLocalDateTime {
	timestamp: number
	warning?: string
}

export function formatLocalDateTime(value: number | Date = Date.now()): string {
	const date = value instanceof Date ? value : new Date(value)
	if (!Number.isFinite(date.getTime())) throw new Error("Cannot format invalid local datetime")
	return [
		pad(date.getFullYear(), 4),
		"-",
		pad(date.getMonth() + 1),
		"-",
		pad(date.getDate()),
		" ",
		pad(date.getHours()),
		":",
		pad(date.getMinutes()),
		":",
		pad(date.getSeconds()),
	].join("")
}

export function formatLocalDateTimeWithWeekday(value: number | Date = Date.now()): string {
	const date = value instanceof Date ? value : new Date(value)
	if (!Number.isFinite(date.getTime())) throw new Error("Cannot format invalid local datetime")
	return `${formatLocalDateTime(date)} (${formatLocalWeekday(date)})`
}

export function formatLocalWeekday(value: number | Date = Date.now()): string {
	const date = value instanceof Date ? value : new Date(value)
	if (!Number.isFinite(date.getTime())) throw new Error("Cannot format invalid local datetime")
	return WEEKDAYS[date.getDay()]
}

export function parseLocalDateTime(value: string, field = "datetime"): number {
	const trimmed = value.trim()
	const match = LOCAL_DATETIME_RE.exec(trimmed)
	if (!match) throw new Error(`${field} must use local datetime format ${LOCAL_DATETIME_FORMAT}`)

	const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw] = match
	const year = Number(yearRaw)
	const month = Number(monthRaw)
	const day = Number(dayRaw)
	const hour = Number(hourRaw)
	const minute = Number(minuteRaw)
	const second = Number(secondRaw)
	const date = new Date(year, month - 1, day, hour, minute, second, 0)
	if (
		date.getFullYear() !== year ||
		date.getMonth() !== month - 1 ||
		date.getDate() !== day ||
		date.getHours() !== hour ||
		date.getMinutes() !== minute ||
		date.getSeconds() !== second
	) {
		throw new Error(`${field} must be a real local datetime (${LOCAL_DATETIME_FORMAT})`)
	}
	return date.getTime()
}

export function parseLocalDateTimeOrLegacyIso(value: string, field = "datetime"): number {
	const trimmed = value.trim()
	if (!trimmed) throw new Error(`${field} is required`)
	if (LOCAL_DATETIME_RE.test(trimmed)) return parseLocalDateTime(trimmed, field)
	const timestamp = parseIsoDateTime(trimmed)
	if (timestamp !== null) return timestamp
	throw new Error(`${field} must use local datetime format ${LOCAL_DATETIME_FORMAT}`)
}

export function recoverLocalDateTimeInput(
	value: unknown,
	field = "datetime",
	now: number | Date = Date.now(),
): RecoveredLocalDateTime {
	const fallback = now instanceof Date ? now.getTime() : now
	if (typeof value === "number" && Number.isFinite(value)) {
		return { timestamp: value, warning: `${field} was numeric; treating it as an epoch timestamp.` }
	}
	if (typeof value !== "string" || !value.trim()) {
		return { timestamp: fallback, warning: `${field} was missing; using the current local time.` }
	}

	const trimmed = value.trim()
	const localDateTime = LOCAL_DATETIME_RE.exec(trimmed)
	if (localDateTime) {
		return recoveredDateFromParts(
			localDateTime.slice(1, 7).map(Number),
			field,
			fallback,
			undefined,
			`${field} looked like a local datetime but was not real; using the current local time.`,
		)
	}

	if (LEGACY_ISO_DATETIME_RE.test(trimmed)) {
		const timestamp = parseIsoDateTime(trimmed)
		if (timestamp !== null) {
			return {
				timestamp,
				warning: `${field} was ISO-like; applied its timezone offset and converted it to local ${LOCAL_DATETIME_FORMAT}.`,
			}
		}
		return {
			timestamp: fallback,
			warning: `${field} looked ISO-like but was not a real datetime; using the current local time.`,
		}
	}

	const localMinute = LOCAL_DATETIME_MINUTE_RE.exec(trimmed)
	if (localMinute) {
		return recoveredDateFromParts(
			[...localMinute.slice(1, 6).map(Number), 0],
			field,
			fallback,
			`${field} omitted seconds; normalized to ${LOCAL_DATETIME_FORMAT}.`,
			`${field} looked like a local datetime but was not real; using the current local time.`,
		)
	}

	const localDate = LOCAL_DATE_RE.exec(trimmed)
	if (localDate) {
		return recoveredDateFromParts(
			[...localDate.slice(1, 4).map(Number), 0, 0, 0],
			field,
			fallback,
			`${field} was date-only; using local midnight.`,
			`${field} looked like a date but was not real; using the current local time.`,
		)
	}

	const localTime = LOCAL_TIME_RE.exec(trimmed)
	if (localTime) {
		const base = new Date(fallback)
		const hour = Number(localTime[1])
		const minute = Number(localTime[2])
		const second = Number(localTime[3] ?? 0)
		return recoveredDateFromParts(
			[base.getFullYear(), base.getMonth() + 1, base.getDate(), hour, minute, second],
			field,
			fallback,
			`${field} was time-only; using today's local date.`,
			`${field} looked like a time but was not real; using the current local time.`,
		)
	}

	return {
		timestamp: fallback,
		warning: `${field} could not be parsed; using the current local time and preserving the memory content.`,
	}
}

function recoveredDateFromParts(
	parts: number[],
	field: string,
	fallback: number,
	warning: string | undefined,
	invalidWarning: string,
): RecoveredLocalDateTime {
	try {
		return { timestamp: dateFromParts(parts, field), warning }
	} catch {
		return { timestamp: fallback, warning: invalidWarning }
	}
}

function parseIsoDateTime(value: string): number | null {
	const match = LEGACY_ISO_DATETIME_RE.exec(value)
	if (!match) return null
	if (!validIsoDateTimeParts(match.slice(1, 7).map(Number))) return null
	const timestamp = Date.parse(value)
	return Number.isFinite(timestamp) ? timestamp : null
}

function validIsoDateTimeParts(parts: number[]): boolean {
	const [year, month, day, hour, minute, second] = parts
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false
	if (!Number.isInteger(hour) || !Number.isInteger(minute) || !Number.isInteger(second)) return false
	if (month < 1 || month > 12) return false
	if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) return false
	return day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate()
}

function dateFromParts(parts: number[], field: string): number {
	const [year, month, day, hour, minute, second] = parts
	const date = new Date(year, month - 1, day, hour, minute, second, 0)
	if (
		date.getFullYear() !== year ||
		date.getMonth() !== month - 1 ||
		date.getDate() !== day ||
		date.getHours() !== hour ||
		date.getMinutes() !== minute ||
		date.getSeconds() !== second
	) {
		throw new Error(`${field} must be a real local datetime (${LOCAL_DATETIME_FORMAT})`)
	}
	return date.getTime()
}

function pad(value: number, size = 2): string {
	return String(value).padStart(size, "0")
}
