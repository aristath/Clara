const datePartsSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		year: {
			type: "integer",
			minimum: 1,
			maximum: 9999,
			description: "Gregorian year. Required for non-recurring range queries and most recurring items.",
		},
		month: { type: "integer", minimum: 1, maximum: 12, description: "Month number from 1 to 12." },
		day: { type: "integer", minimum: 1, maximum: 31, description: "Day of month." },
		hour: { type: "integer", minimum: 0, maximum: 23, description: "Hour from 0 to 23." },
		minute: { type: "integer", minimum: 0, maximum: 59, description: "Minute from 0 to 59." },
		second: { type: "integer", minimum: 0, maximum: 59, description: "Second from 0 to 59." },
		millisecond: { type: "integer", minimum: 0, maximum: 999, description: "Millisecond from 0 to 999." },
		timeZone: {
			type: "string",
			description:
				"Optional input timezone. Clara converts it to the application timezone; omit it for local dates.",
		},
	},
} as const

const dateStringSchema = {
	type: "string",
	description:
		"A date such as 2026-10-29 09:30, 29/10/2026 09:30, or ISO 8601 with an offset. Uses Clara's configured timezone when omitted.",
} as const
export const dateSchema = { anyOf: [datePartsSchema, dateStringSchema] } as const
export const completeDateSchema = {
	anyOf: [{ ...datePartsSchema, required: ["year", "month", "day"] }, dateStringSchema],
} as const

export function dateArg(value: unknown, field: string): Record<string, unknown> | string {
	if (typeof value === "string" || (value && typeof value === "object" && !Array.isArray(value)))
		return value as Record<string, unknown> | string
	throw new Error(`${field} must be date parts or a date string`)
}
export function optionalDateArg(value: unknown, field: string) {
	return value == null ? value : dateArg(value, field)
}

const nDaySchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		"@type": { type: "string", enum: ["NDay"], description: "Must be NDay." },
		day: { type: "string", enum: ["mo", "tu", "we", "th", "fr", "sa", "su"], description: "Weekday code." },
		nthOfPeriod: {
			type: "integer",
			minimum: -53,
			maximum: 53,
			description: "Nth weekday in the period. Use 2 for second Wednesday, -1 for last Wednesday. Do not use 0.",
		},
	},
	required: ["@type", "day"],
} as const

export const recurrenceSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		"@type": { type: "string", enum: ["RecurrenceRule"], description: "Must be RecurrenceRule." },
		frequency: {
			type: "string",
			enum: ["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"],
			description: "Repeat frequency.",
		},
		interval: { type: "integer", minimum: 1, description: "Repeat every N frequency periods." },
		firstDayOfWeek: {
			type: "string",
			enum: ["mo", "tu", "we", "th", "fr", "sa", "su"],
			description: "Week start for weekly rules.",
		},
		byDay: {
			type: "array",
			minItems: 1,
			items: nDaySchema,
			description:
				"Weekday filters. Supports nthOfPeriod for patterns such as the second Wednesday of each month.",
		},
		byMonth: {
			type: "array",
			minItems: 1,
			items: { type: "string", enum: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"] },
			description: "Month filters as JSCalendar month strings.",
		},
		byMonthDay: {
			type: "array",
			minItems: 1,
			items: { type: "integer", minimum: -31, maximum: 31 },
			description: "Day-of-month filters. Do not use 0.",
		},
		byYearDay: {
			type: "array",
			minItems: 1,
			items: { type: "integer", minimum: -366, maximum: 366 },
			description: "Day-of-year filters. Do not use 0.",
		},
		byWeekNo: {
			type: "array",
			minItems: 1,
			items: { type: "integer", minimum: -53, maximum: 53 },
			description: "ISO week-number filters. Do not use 0.",
		},
		byHour: {
			type: "array",
			minItems: 1,
			items: { type: "integer", minimum: 0, maximum: 23 },
			description: "Hour filters.",
		},
		byMinute: {
			type: "array",
			minItems: 1,
			items: { type: "integer", minimum: 0, maximum: 59 },
			description: "Minute filters.",
		},
		bySecond: {
			type: "array",
			minItems: 1,
			items: { type: "integer", minimum: 0, maximum: 60 },
			description: "Second filters.",
		},
		bySetPosition: {
			type: "array",
			minItems: 1,
			items: { type: "integer", minimum: -366, maximum: 366 },
			description: "Position filter within the generated candidate set. Do not use 0.",
		},
		count: {
			type: "integer",
			minimum: 1,
			description:
				"Maximum number of recurrence instances. If until is also supplied, the earlier ending applies.",
		},
		until: {
			type: "string",
			description:
				"Inclusive local recurrence end. Accepts date parts rendered as YYYY-MM-DDTHH:mm[:ss] or a common date string. If count is also supplied, the earlier ending applies.",
		},
		rscale: { type: "string", enum: ["gregorian"], description: "Only gregorian is supported." },
		skip: {
			type: "string",
			enum: ["omit"],
			description: "Only omit is supported; invalid generated dates are skipped.",
		},
	},
	required: ["@type", "frequency"],
} as const
