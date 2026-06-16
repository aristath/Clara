/**
 * Single source of truth for how Clara formats dates and times. Day-first dates
 * and 24-hour time, independent of the device's locale. Change DATE_LOCALE (e.g.
 * to "el-GR") to relocalise the whole app from one place.
 */

export const DATE_LOCALE = "en-GB"

export const dateFormat = new Intl.DateTimeFormat(DATE_LOCALE, {
	weekday: "short",
	year: "numeric",
	month: "short",
	day: "numeric",
})

export const timeFormat = new Intl.DateTimeFormat(DATE_LOCALE, { hour: "2-digit", minute: "2-digit" })

export const dateTimeFormat = new Intl.DateTimeFormat(DATE_LOCALE, {
	year: "numeric",
	month: "short",
	day: "numeric",
	hour: "2-digit",
	minute: "2-digit",
})

export function formatDate(value: Date | number | string): string {
	return dateFormat.format(new Date(value))
}

export function formatTime(value: Date | number | string): string {
	return timeFormat.format(new Date(value))
}

export function formatDateTime(value: Date | number | string): string {
	return dateTimeFormat.format(new Date(value))
}
