export const LOCAL_DATETIME_FORMAT = "YYYY-MM-DD HH:mm:ss"
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/
export function formatLocalDateTime(value = Date.now()) {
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
export function formatLocalDateTimeWithWeekday(value = Date.now()) {
	const date = value instanceof Date ? value : new Date(value)
	if (!Number.isFinite(date.getTime())) throw new Error("Cannot format invalid local datetime")
	return `${formatLocalDateTime(date)} (${formatLocalWeekday(date)})`
}
export function formatLocalWeekday(value = Date.now()) {
	const date = value instanceof Date ? value : new Date(value)
	if (!Number.isFinite(date.getTime())) throw new Error("Cannot format invalid local datetime")
	return WEEKDAYS[date.getDay()]
}
export function parseLocalDateTime(value, field = "datetime") {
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
function pad(value, size = 2) {
	return String(value).padStart(size, "0")
}
