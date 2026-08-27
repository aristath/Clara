export type RecurrenceChoice = "none" | "daily" | "weekly" | "monthly" | "yearly" | "hourly" | "custom"

export const RECURRENCE_OPTIONS = [
	{ value: "none", label: "Does not repeat" },
	{ value: "daily", label: "Daily" },
	{ value: "weekly", label: "Weekly" },
	{ value: "monthly", label: "Monthly" },
	{ value: "yearly", label: "Yearly" },
	{ value: "hourly", label: "Hourly" },
] as const

export const REMINDER_OPTIONS = [
	{ value: "off", label: "Off" },
	{ value: "0", label: "At time" },
	{ value: "10", label: "10 minutes before" },
	{ value: "60", label: "1 hour before" },
	{ value: "1440", label: "1 day before" },
]

const SIMPLE_RECURRENCE_FIELDS = new Set(["@type", "frequency", "interval", "count", "until"])

export function recurrenceChoice(recurrence: Record<string, unknown> | null): RecurrenceChoice {
	if (!recurrence) return "none"
	const frequency = recurrence.frequency
	if (typeof frequency !== "string" || !RECURRENCE_OPTIONS.some((option) => option.value === frequency))
		return "custom"
	return frequency as RecurrenceChoice
}

export function hasAdvancedRecurrence(recurrence: Record<string, unknown> | null): boolean {
	return recurrence !== null && Object.keys(recurrence).some((field) => !SIMPLE_RECURRENCE_FIELDS.has(field))
}

export function recurrencePayload(
	choice: RecurrenceChoice,
	interval: number,
	count: number | null,
	original: Record<string, unknown> | null,
	until: string | null = null,
): Record<string, unknown> | null {
	if (choice === "none") return null
	if (choice === "custom") return original
	const value: Record<string, unknown> = original?.frequency === choice ? { ...original } : {}
	value["@type"] = "RecurrenceRule"
	value.frequency = choice
	if (interval === 1) delete value.interval
	else value.interval = interval
	delete value.count
	delete value.until
	if (count !== null) value.count = count
	else if (until) value.until = until
	return value
}
