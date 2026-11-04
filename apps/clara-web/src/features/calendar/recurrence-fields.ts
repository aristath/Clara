export type RecurrenceRule = Record<string, unknown> & {
	frequency?: string
	interval?: number
	count?: number
	until?: string
	firstDayOfWeek?: string
}
export function recurrenceListValues(text: string, strings: boolean): (string | number)[] | undefined {
	const parts = text
		.split(",")
		.map((n) => n.trim())
		.filter(Boolean)
	return parts.length ? parts.map((n) => (strings ? n : Number(n))) : undefined
}
export const frequencies = ["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"]
export const days = [
	{ value: "mo", label: "Monday" },
	{ value: "tu", label: "Tuesday" },
	{ value: "we", label: "Wednesday" },
	{ value: "th", label: "Thursday" },
	{ value: "fr", label: "Friday" },
	{ value: "sa", label: "Saturday" },
	{ value: "su", label: "Sunday" },
]
export const filters = [
	["byMonth", "Months", "1–12"],
	["byMonthDay", "Days of month", "1–31 or -1 for the last day"],
	["byYearDay", "Days of year", "1–366 or negative from year's end"],
	["byWeekNo", "Week numbers", "1–53 or negative from year's end"],
	["byHour", "Hours", "0–23"],
	["byMinute", "Minutes", "0–59"],
	["bySecond", "Seconds", "0–60"],
	["bySetPosition", "Positions in each period", "1 for first, -1 for last"],
] as const
