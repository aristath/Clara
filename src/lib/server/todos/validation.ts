import { TODO_PRIORITIES, type TodoPriority, type TodoItem } from "./types.ts"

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
