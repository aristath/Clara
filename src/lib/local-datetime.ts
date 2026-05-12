export const LOCAL_DATETIME_FORMAT = 'YYYY-MM-DD HH:mm:ss'

const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
const LEGACY_ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

export function formatLocalDateTime(value: number | Date = Date.now()): string {
	const date = value instanceof Date ? value : new Date(value)
	if (!Number.isFinite(date.getTime())) throw new Error('Cannot format invalid local datetime')
	return [
		pad(date.getFullYear(), 4),
		'-',
		pad(date.getMonth() + 1),
		'-',
		pad(date.getDate()),
		' ',
		pad(date.getHours()),
		':',
		pad(date.getMinutes()),
		':',
		pad(date.getSeconds()),
	].join('')
}

export function parseLocalDateTime(value: string, field = 'datetime'): number {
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
		date.getFullYear() !== year
		|| date.getMonth() !== month - 1
		|| date.getDate() !== day
		|| date.getHours() !== hour
		|| date.getMinutes() !== minute
		|| date.getSeconds() !== second
	) {
		throw new Error(`${field} must be a real local datetime (${LOCAL_DATETIME_FORMAT})`)
	}
	return date.getTime()
}

export function parseLocalDateTimeOrLegacyIso(value: string, field = 'datetime'): number {
	const trimmed = value.trim()
	if (!trimmed) throw new Error(`${field} is required`)
	if (LOCAL_DATETIME_RE.test(trimmed)) return parseLocalDateTime(trimmed, field)
	if (LEGACY_ISO_DATETIME_RE.test(trimmed)) {
		const timestamp = Date.parse(trimmed)
		if (Number.isFinite(timestamp)) return timestamp
	}
	throw new Error(`${field} must use local datetime format ${LOCAL_DATETIME_FORMAT}`)
}

function pad(value: number, size = 2): string {
	return String(value).padStart(size, '0')
}
