const pad = (n, width = 2) => String(n).padStart(width, "0")
export function timeInputValue(at) {
	if (at.hour === undefined) return ""
	return (
		pad(at.hour) +
		":" +
		pad(at.minute ?? 0) +
		(at.second !== undefined || at.millisecond !== undefined ? ":" + pad(at.second ?? 0) : "") +
		(at.millisecond !== undefined ? "." + pad(at.millisecond, 3) : "")
	)
}
export function timeInputParts(value) {
	const match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value)
	if (!match) return null
	return {
		hour: +match[1],
		minute: +match[2],
		...(match[3] ? { second: +match[3] } : {}),
		...(match[4] ? { millisecond: +match[4].padEnd(3, "0") } : {}),
	}
}
export function dateInputValue(at) {
	return (
		pad(at.year, 4) +
		"-" +
		pad(at.month) +
		"-" +
		pad(at.day) +
		"T" +
		pad(at.hour ?? 0) +
		":" +
		pad(at.minute ?? 0) +
		":" +
		pad(at.second ?? 0) +
		"." +
		pad(at.millisecond ?? 0, 3)
	)
}
export function dateInputParts(value, zone) {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value)
	if (!match) return null
	return {
		year: +match[1],
		month: +match[2],
		day: +match[3],
		hour: +match[4],
		minute: +match[5],
		...(match[6] ? { second: +match[6] } : {}),
		...(match[7] ? { millisecond: +match[7].padEnd(3, "0") } : {}),
		...(zone ? { timeZone: zone } : {}),
	}
}
export function instantDateParts(instant, timeZone) {
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(instant)
	const value = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
	return { year: +value.year, month: +value.month, day: +value.day, hour: +value.hour, minute: +value.minute }
}
export function instantInputValue(instant, timeZone) {
	return dateInputValue(instantDateParts(instant, timeZone)).slice(0, 16)
}
