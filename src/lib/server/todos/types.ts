import type { RecurrenceRule } from "../events/store.ts"

export type JsonObject = Record<string, unknown>

export type TodoPriority = "low" | "normal" | "high" | "urgent"
export const TODO_PRIORITIES: TodoPriority[] = ["low", "normal", "high", "urgent"]

export interface TodoDateParts extends JsonObject {
	year: number
	month: number
	day: number
	hour?: number
	minute?: number
	second?: number
	timeZone?: string
}

export interface TodoItem {
	id: number
	title: string
	description: string
	done: boolean
	priority: TodoPriority
	tags: string[]
	dependencyIds: number[]
	dueAt: TodoDateParts | null
	metadata: JsonObject
	sortOrder: number
	createdAt: number
	updatedAt: number
	completedAt: number | null
	archivedAt: number | null
	recurrence: RecurrenceRule | null
	recurrenceSeriesId: string | null
	recurrenceParentId: number | null
	recurrenceIndex: number
}

export interface TodoItemInput {
	/** Stable identity for retrying the same create after an interrupted response. */
	requestId?: string
	title: string
	description?: string
	done?: boolean
	priority?: TodoPriority
	tags?: string[]
	dependencyIds?: number[]
	dueAt?: JsonObject | string | null
	metadata?: JsonObject
	sortOrder?: number | null
	archived?: boolean
	recurrence?: JsonObject | null
}

export interface TodoItemPatch {
	title?: string
	description?: string
	done?: boolean
	priority?: TodoPriority
	tags?: string[]
	dependencyIds?: number[]
	dueAt?: JsonObject | string | null
	metadata?: JsonObject
	sortOrder?: number | null
	archived?: boolean
	recurrence?: JsonObject | null
}

export interface TodoQuery {
	displayQuery?: string
	query?: string
	done?: boolean
	archived?: boolean | "all"
}

/** Trusted mutation provenance supplied by Core integrations, never decoded
 * from user-editable todo metadata. */
export interface TodoMutationContext {
	automationLineage?: string[]
}
