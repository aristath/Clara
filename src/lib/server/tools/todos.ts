import { llmString } from "../llm/strings"
import {
	getTodoHandle,
	TODO_PRIORITIES,
	type JsonObject,
	type TodoItem,
	type TodoItemPatch,
	type TodoPriority,
} from "../todos/store"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
} from "./types"

export const dueAtSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		year: { type: "integer", minimum: 1, maximum: 9999, description: "Gregorian year." },
		month: { type: "integer", minimum: 1, maximum: 12, description: "Month number from 1 to 12." },
		day: { type: "integer", minimum: 1, maximum: 31, description: "Day of month." },
		hour: { type: "integer", minimum: 0, maximum: 23, description: "Hour from 0 to 23." },
		minute: { type: "integer", minimum: 0, maximum: 59, description: "Minute from 0 to 59." },
		second: { type: "integer", minimum: 0, maximum: 59, description: "Second from 0 to 59." },
		timeZone: { type: "string", description: "IANA time zone, for example Europe/Athens." },
	},
	required: ["year", "month", "day"],
} as const

const nullableDueAtSchema = { anyOf: [dueAtSchema, { type: "null" }] } as const
const prioritySchema = { type: "string", enum: TODO_PRIORITIES } as const
const tagsSchema = { type: "array", items: { type: "string" } } as const
const dependencyIdsSchema = { type: "array", items: { type: "integer", minimum: 1 } } as const
export const recurrenceSchema = {
	type: "object",
	additionalProperties: false,
	properties: {
		"@type": { type: "string", enum: ["RecurrenceRule"] },
		frequency: {
			type: "string",
			enum: ["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"],
		},
		interval: { type: "integer", minimum: 1 },
		firstDayOfWeek: { type: "string", enum: ["mo", "tu", "we", "th", "fr", "sa", "su"] },
		byDay: {
			type: "array",
			minItems: 1,
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					"@type": { type: "string", enum: ["NDay"] },
					day: { type: "string", enum: ["mo", "tu", "we", "th", "fr", "sa", "su"] },
					nthOfPeriod: { type: "integer", minimum: -53, maximum: 53 },
				},
				required: ["@type", "day"],
			},
		},
		byMonth: { type: "array", minItems: 1, items: { type: "string" } },
		byMonthDay: { type: "array", minItems: 1, items: { type: "integer", minimum: -31, maximum: 31 } },
		byYearDay: { type: "array", minItems: 1, items: { type: "integer", minimum: -366, maximum: 366 } },
		byWeekNo: { type: "array", minItems: 1, items: { type: "integer", minimum: -53, maximum: 53 } },
		byHour: { type: "array", minItems: 1, items: { type: "integer", minimum: 0, maximum: 23 } },
		byMinute: { type: "array", minItems: 1, items: { type: "integer", minimum: 0, maximum: 59 } },
		bySecond: { type: "array", minItems: 1, items: { type: "integer", minimum: 0, maximum: 60 } },
		bySetPosition: { type: "array", minItems: 1, items: { type: "integer", minimum: -366, maximum: 366 } },
		count: { type: "integer", minimum: 1 },
		until: { type: "string" },
		rscale: { type: "string", enum: ["gregorian"] },
		skip: { type: "string", enum: ["omit"] },
	},
	required: ["@type", "frequency"],
} as const
const nullableRecurrenceSchema = { anyOf: [recurrenceSchema, { type: "null" }] } as const

export const todoTools: BuiltinTool[] = [
	{
		name: "todo_add",
		definition: {
			type: "function",
			function: {
				name: "todo_add",
				description: "",
				parameters: {
					type: "object",
					properties: {
						title: { type: "string", description: "" },
						description: { type: "string", description: "" },
						priority: { ...prioritySchema, description: "" },
						tags: { ...tagsSchema, description: "" },
						dependency_ids: { ...dependencyIdsSchema, description: "" },
						due_at: { ...nullableDueAtSchema, description: "" },
						recurrence: { ...nullableRecurrenceSchema, description: "" },
						metadata: { type: "object", description: "" },
					},
					required: ["title"],
				},
			},
		},
		execute: (args) => {
			const item = getTodoHandle().createItem({
				title: requiredStringArg(args.title, "title"),
				description: optionalStringArg(args.description, "description"),
				priority: optionalPriorityArg(args.priority),
				tags: optionalTagsArg(args.tags),
				dependencyIds: optionalDependencyIdsArg(args.dependency_ids),
				dueAt: optionalNullableJsonObjectArg(args.due_at, "due_at"),
				recurrence: optionalNullableJsonObjectArg(args.recurrence, "recurrence"),
				metadata: jsonObjectArg(args.metadata, "metadata"),
			})
			return {
				ok: true,
				text: llmString("tool_results.todo_item.added", { id: item.id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "todo_change",
		definition: {
			type: "function",
			function: {
				name: "todo_change",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "number", description: "" },
						title: { type: "string", description: "" },
						description: { type: "string", description: "" },
						done: { type: "boolean", description: "" },
						priority: { ...prioritySchema, description: "" },
						tags: { ...tagsSchema, description: "" },
						dependency_ids: { ...dependencyIdsSchema, description: "" },
						due_at: { ...nullableDueAtSchema, description: "" },
						recurrence: { ...nullableRecurrenceSchema, description: "" },
						archived: { type: "boolean", description: "" },
						metadata: { type: "object", description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: (args) => {
			const id = requiredIdArg(args.id)
			const patch: TodoItemPatch = {}
			if (Object.hasOwn(args, "title")) patch.title = requiredStringArg(args.title, "title")
			if (Object.hasOwn(args, "description"))
				patch.description = optionalStringArg(args.description, "description") ?? ""
			if (Object.hasOwn(args, "done")) patch.done = optionalBooleanArg(args.done, "done")
			if (Object.hasOwn(args, "priority")) patch.priority = optionalPriorityArg(args.priority)
			if (Object.hasOwn(args, "tags")) patch.tags = optionalTagsArg(args.tags) ?? []
			if (Object.hasOwn(args, "dependency_ids"))
				patch.dependencyIds = optionalDependencyIdsArg(args.dependency_ids) ?? []
			if (Object.hasOwn(args, "due_at")) patch.dueAt = optionalNullableJsonObjectArg(args.due_at, "due_at")
			if (Object.hasOwn(args, "recurrence"))
				patch.recurrence = optionalNullableJsonObjectArg(args.recurrence, "recurrence")
			if (Object.hasOwn(args, "archived")) patch.archived = optionalBooleanArg(args.archived, "archived")
			if (Object.hasOwn(args, "metadata")) patch.metadata = jsonObjectArg(args.metadata, "metadata") ?? {}
			const item = getTodoHandle().updateItem(id, patch)
			if (!item) {
				return {
					ok: false,
					text: llmString("tool_results.todo_item.not_found", { id }),
					data: { id, found: false },
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.todo_item.changed", { id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "todo_complete",
		definition: {
			type: "function",
			function: {
				name: "todo_complete",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "number", description: "" },
						done: { type: "boolean", description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: (args) => {
			const id = requiredIdArg(args.id)
			const done = Object.hasOwn(args, "done") ? (optionalBooleanArg(args.done, "done") ?? true) : true
			const item = getTodoHandle().updateItem(id, { done })
			if (!item) {
				return {
					ok: false,
					text: llmString("tool_results.todo_item.not_found", { id }),
					data: { id, found: false },
				}
			}
			const nextItem = done ? getTodoHandle().getSuccessor(id) : null
			return {
				ok: true,
				text: llmString(done ? "tool_results.todo_item.completed" : "tool_results.todo_item.reopened", { id }),
				data: { item: publicItem(item), next_item: nextItem ? publicItem(nextItem) : null },
			}
		},
	},
	{
		name: "todo_remove",
		definition: {
			type: "function",
			function: {
				name: "todo_remove",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "number", description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: (args) => {
			const id = requiredIdArg(args.id)
			const deleted = getTodoHandle().deleteItem(id)
			return {
				ok: deleted,
				text: deleted
					? llmString("tool_results.todo_item.removed", { id })
					: llmString("tool_results.todo_item.not_found", { id }),
				data: { id, deleted },
			}
		},
	},
	{
		name: "todo_show",
		definition: {
			type: "function",
			function: {
				name: "todo_show",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "number", description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: (args) => {
			const id = requiredIdArg(args.id)
			const item = getTodoHandle().getItem(id)
			if (!item) {
				return {
					ok: false,
					text: llmString("tool_results.todo_item.not_found", { id }),
					data: { id, found: false },
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.todo_item.shown", { id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "todo_query",
		definition: {
			type: "function",
			function: {
				name: "todo_query",
				description: "",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: "" },
						done: { type: "boolean", description: "" },
						archived: { type: "string", enum: ["active", "archived", "all"], description: "" },
						limit: { type: "integer", minimum: 1, maximum: 500, description: "" },
						cursor: { type: "string", description: "" },
					},
				},
			},
		},
		execute: (args) => {
			const query = optionalStringArg(args.query, "query")?.trim()
			const done = Object.hasOwn(args, "done") ? optionalBooleanArg(args.done, "done") : undefined
			const archived = optionalArchiveFilter(args.archived)
			const page = getTodoHandle().queryPage({
				query: query ?? "",
				done,
				archived,
				limit: optionalFiniteNumberArg(args.limit, "limit"),
				cursor: optionalStringArg(args.cursor, "cursor"),
			})
			const items = page.items
			return {
				ok: true,
				text: llmString("tool_results.todo_query.results", {
					count: items.length,
					results: items.map(formatItem).join("\n") || "(none)",
				}),
				data: { items: items.map(publicItem), next_cursor: page.nextCursor, warnings: page.warnings },
			}
		},
	},
]

function formatItem(item: TodoItem): string {
	const check = item.done ? "x" : " "
	const due = item.dueAt ? ` (due ${formatJson(item.dueAt)})` : ""
	const priority = item.priority === "normal" ? "" : ` [${item.priority}]`
	const dependencies = item.dependencyIds.length
		? ` depends on ${item.dependencyIds.map((id) => `#${id}`).join(", ")}`
		: ""
	return `- [${check}] [${item.id}] ${item.title}${priority}${due}${dependencies}`
}

function publicItem(item: TodoItem) {
	return {
		id: item.id,
		title: item.title,
		description: item.description,
		done: item.done,
		priority: item.priority,
		tags: item.tags,
		dependency_ids: item.dependencyIds,
		due_at: item.dueAt,
		metadata: item.metadata,
		sort_order: item.sortOrder,
		created_at: item.createdAt,
		updated_at: item.updatedAt,
		completed_at: item.completedAt,
		archived_at: item.archivedAt,
		recurrence: item.recurrence,
		recurrence_series_id: item.recurrenceSeriesId,
		recurrence_parent_id: item.recurrenceParentId,
		recurrence_index: item.recurrenceIndex,
	}
}

function requiredNumberArg(value: unknown, field: string): number {
	const number = optionalFiniteNumberArg(value, field)
	if (number === undefined) throw new Error(`${field} must be a finite number`)
	return number
}

function requiredIdArg(value: unknown): number {
	const id = requiredNumberArg(value, "id")
	if (!Number.isSafeInteger(id) || id < 1) throw new Error("id must be a positive integer")
	return id
}

function optionalPriorityArg(value: unknown): TodoPriority | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "string" || !TODO_PRIORITIES.includes(value as TodoPriority)) {
		throw new Error(`priority must be one of ${TODO_PRIORITIES.join(", ")}`)
	}
	return value as TodoPriority
}

function optionalArchiveFilter(value: unknown): boolean | "all" | undefined {
	if (value === undefined || value === null || value === "active") return false
	if (value === "archived") return true
	if (value === "all") return "all"
	throw new Error("archived must be active, archived, or all")
}

function optionalTagsArg(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error("tags must be an array of strings")
	return value as string[]
}

function optionalDependencyIdsArg(value: unknown): number[] | undefined {
	if (value === undefined || value === null) return undefined
	if (!Array.isArray(value)) throw new Error("dependency_ids must be an array of positive integer ids")
	const ids: number[] = []
	for (const entry of value) {
		if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1) {
			throw new Error("dependency_ids must be an array of positive integer ids")
		}
		if (!ids.includes(entry)) ids.push(entry)
	}
	return ids
}

function jsonObjectArg(value: unknown, field: string): JsonObject | undefined {
	if (value === undefined || value === null) return undefined
	return requiredJsonObjectArg(value, field)
}

function requiredJsonObjectArg(value: unknown, field: string): JsonObject {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${field} must be an object`)
	return value as JsonObject
}

function optionalNullableJsonObjectArg(value: unknown, field: string): JsonObject | null | undefined {
	if (value === undefined) return undefined
	if (value === null) return null
	return requiredJsonObjectArg(value, field)
}

function formatJson(value: JsonObject): string {
	return JSON.stringify(value)
}
