import { TODO_PRIORITIES, type TodoPriority, type TodoDateParts, type TodoItem, type JsonObject } from "./types.ts"

export function itemMatchesQuery(item: TodoItem, query: string): boolean {
	const needles = queryTokens(query)
	if (!needles.length) return true
	const haystack = [
		item.title,
		item.description,
		item.priority,
		item.tags.join(" "),
		item.dependencyIds.join(" "),
		JSON.stringify(item.metadata),
		JSON.stringify(item.dueAt),
		JSON.stringify(item.recurrence),
		item.archivedAt === null ? "active" : "archived",
	]
		.join(" ")
		.toLocaleLowerCase()
	return needles.every((needle) => haystack.includes(needle))
}

function queryTokens(query: string): string[] {
	return query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

export function normalizePriority(value: unknown): TodoPriority {
	if (value === undefined || value === null) return "normal"
	if (typeof value !== "string" || !TODO_PRIORITIES.includes(value as TodoPriority)) {
		throw new Error(`priority must be one of ${TODO_PRIORITIES.join(", ")}`)
	}
	return value as TodoPriority
}

export function normalizeTags(value: unknown): string[] {
	if (value === undefined || value === null) return []
	if (!Array.isArray(value)) throw new Error("tags must be an array of strings")
	const tags: string[] = []
	for (const entry of value) {
		if (typeof entry !== "string") throw new Error("tags must be an array of strings")
		const trimmed = entry.trim()
		if (trimmed && !tags.includes(trimmed)) tags.push(trimmed)
	}
	return tags
}

export function normalizeDependencyIds(value: unknown): number[] {
	if (value === undefined || value === null) return []
	if (!Array.isArray(value)) throw new Error("dependency_ids must be an array of positive integer ids")
	const ids: number[] = []
	for (const entry of value) {
		if (typeof entry !== "number" || !Number.isSafeInteger(entry) || entry < 1) {
			throw new Error("dependency_ids must be an array of positive integer ids")
		}
		if (!ids.includes(entry)) ids.push(entry)
	}
	return ids
}

export function normalizeDueAt(value: unknown): TodoDateParts {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("due_at must be an object")
	const parts = value as JsonObject
	const year = requiredDatePart(parts.year, "due_at.year", 1, 9999)
	const month = requiredDatePart(parts.month, "due_at.month", 1, 12)
	const day = requiredDatePart(parts.day, "due_at.day", 1, 31)
	const result: TodoDateParts = { year, month, day }
	const hour = optionalDatePart(parts.hour, "due_at.hour", 0, 23)
	const minute = optionalDatePart(parts.minute, "due_at.minute", 0, 59)
	const second = optionalDatePart(parts.second, "due_at.second", 0, 59)
	const timeZone = normalizeTimeZone(parts.timeZone, "due_at.timeZone")
	if (day > maxMonthDay(month, year)) throw new Error("due_at has invalid date parts")
	if (hour !== null) result.hour = hour
	if (minute !== null) result.minute = minute
	if (second !== null) result.second = second
	if (timeZone !== null) result.timeZone = timeZone
	return result
}

function normalizeTimeZone(value: unknown, field: string): string | null {
	if (value === undefined || value === null) return null
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be an IANA time-zone identifier`)
	const timeZone = value.trim()
	try {
		new Intl.DateTimeFormat("en-US", { timeZone }).format(0)
	} catch {
		throw new Error(`${field} must be an IANA time-zone identifier`)
	}
	return timeZone
}

function requiredDatePart(value: unknown, field: string, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${field} must be an integer from ${min} to ${max}`)
	}
	return value
}

function optionalDatePart(value: unknown, field: string, min: number, max: number): number | null {
	if (value === undefined || value === null) return null
	return requiredDatePart(value, field, min, max)
}

function maxMonthDay(month: number, year: number): number {
	if (month === 2) return isLeapYear(year) ? 29 : 28
	return [4, 6, 9, 11].includes(month) ? 30 : 31
}

function isLeapYear(year: number): boolean {
	return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

export function requiredText(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	const trimmed = value.trim()
	if (!trimmed) throw new Error(`${field} is required`)
	return trimmed
}

export function requiredId(value: number): number {
	if (!Number.isSafeInteger(value) || value < 1) throw new Error("id must be a positive integer")
	return value
}
