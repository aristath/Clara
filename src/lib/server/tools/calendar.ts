import { formatLocalDateTime } from "$lib/local-datetime"
import { llmString } from "../llm/strings"
import { getCalendarHandle, itemMatchesQuery, type CalendarItem, type CalendarItemPatch, type CalendarOccurrence } from "../calendar/store"
import { optionalBooleanArg, optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const calendarTools: BuiltinTool[] = [
	{
		name: "calendar_item_add",
		definition: {
			type: "function",
			function: {
				name: "calendar_item_add",
				description: "",
				parameters: {
					type: "object",
					properties: {
						title: { type: "string", description: "" },
						description: { type: "string", description: "" },
						all_day: { type: "boolean", description: "" },
						metadata: { type: "object", description: "" },
						start_time: { type: "number", description: "" },
						end_time: { type: "number", description: "" },
						recurrence: { type: "string", description: "" },
					},
					required: ["title", "start_time"],
				},
			},
		},
		execute: async (args) => {
			const item = getCalendarHandle().createItem({
				title: requiredStringArg(args.title, "title"),
				description: optionalStringArg(args.description, "description"),
				allDay: optionalBooleanArg(args.all_day, "all_day"),
				metadata: metadataArg(args.metadata),
				startTime: requiredNumberArg(args.start_time, "start_time"),
				endTime: optionalNullableNumberArg(args.end_time, "end_time"),
				recurrence: optionalStringArg(args.recurrence, "recurrence"),
			})
			return {
				ok: true,
				text: llmString("tool_results.calendar_item.added", { id: item.id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "calendar_item_change",
		definition: {
			type: "function",
			function: {
				name: "calendar_item_change",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "number", description: "" },
						title: { type: "string", description: "" },
						description: { type: "string", description: "" },
						all_day: { type: "boolean", description: "" },
						metadata: { type: "object", description: "" },
						start_time: { type: "number", description: "" },
						end_time: { anyOf: [{ type: "number" }, { type: "null" }], description: "" },
						recurrence: { anyOf: [{ type: "string" }, { type: "null" }], description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: async (args) => {
			const id = requiredIdArg(args.id)
			const patch: CalendarItemPatch = {}
			if (Object.hasOwn(args, "title")) patch.title = requiredStringArg(args.title, "title")
			if (Object.hasOwn(args, "description")) patch.description = optionalStringArg(args.description, "description") ?? ""
			if (Object.hasOwn(args, "all_day")) patch.allDay = optionalBooleanArg(args.all_day, "all_day")
			if (Object.hasOwn(args, "metadata")) patch.metadata = metadataArg(args.metadata) ?? {}
			if (Object.hasOwn(args, "start_time")) patch.startTime = requiredNumberArg(args.start_time, "start_time")
			if (Object.hasOwn(args, "end_time")) patch.endTime = optionalNullableNumberArg(args.end_time, "end_time")
			if (Object.hasOwn(args, "recurrence")) patch.recurrence = nullableStringArg(args.recurrence, "recurrence")
			const item = getCalendarHandle().updateItem(id, patch)
			if (!item) {
				return {
					ok: false,
					text: llmString("tool_results.calendar_item.not_found", { id }),
					data: { id, found: false },
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.calendar_item.changed", { id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "calendar_item_remove",
		definition: {
			type: "function",
			function: {
				name: "calendar_item_remove",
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
		execute: async (args) => {
			const id = requiredIdArg(args.id)
			const deleted = getCalendarHandle().deleteItem(id)
			return {
				ok: deleted,
				text: deleted
					? llmString("tool_results.calendar_item.removed", { id })
					: llmString("tool_results.calendar_item.not_found", { id }),
				data: { id, deleted },
			}
		},
	},
	{
		name: "calendar_item_show",
		definition: {
			type: "function",
			function: {
				name: "calendar_item_show",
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
		execute: async (args) => {
			const id = requiredIdArg(args.id)
			const item = getCalendarHandle().getItem(id)
			if (!item) {
				return {
					ok: false,
					text: llmString("tool_results.calendar_item.not_found", { id }),
					data: { id, found: false },
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.calendar_item.shown", { id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "calendar_query",
		definition: {
			type: "function",
			function: {
				name: "calendar_query",
				description: "",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: "" },
						from_time: { type: "number", description: "" },
						to_time: { type: "number", description: "" },
						limit: { type: "number", description: "" },
					},
				},
			},
		},
		execute: async (args) => {
			const query = optionalStringArg(args.query, "query")?.trim()
			const hasFrom = Object.hasOwn(args, "from_time")
			const hasTo = Object.hasOwn(args, "to_time")
			const limit = optionalFiniteNumberArg(args.limit, "limit")
			if ((hasFrom || hasTo) && !(hasFrom && hasTo)) throw new Error("calendar_query requires both from_time and to_time for range queries")
			if (!query && !hasFrom) throw new Error("calendar_query requires query or a from_time/to_time range")

			const calendar = getCalendarHandle()
			const items = hasFrom ? [] : calendar.queryItems({ query: query ?? "", limit })
			const occurrenceLimit = limit === undefined ? 100 : Math.max(1, Math.min(500, Math.floor(limit)))
			const occurrences = hasFrom
				? calendar.listOccurrences({
					fromTime: requiredNumberArg(args.from_time, "from_time"),
					toTime: requiredNumberArg(args.to_time, "to_time"),
					limit: query ? undefined : limit,
				}).filter((occurrence) => !query || occurrenceMatchesQuery(occurrence, query)).slice(0, occurrenceLimit)
				: []
			return {
				ok: true,
				text: llmString("tool_results.calendar_query.results", {
					item_count: items.length,
					occurrence_count: occurrences.length,
					results: [
						...items.map(formatItem),
						...occurrences.map(formatOccurrence),
					].join("\n") || "(none)",
				}),
				data: {
					items: items.map(publicItem),
					occurrences: occurrences.map(publicOccurrence),
				},
			}
		},
	},
]

function formatItem(item: CalendarItem): string {
	const recurrence = item.recurrence ? ` recurring ${item.recurrence}` : ""
	const end = item.endTime === null ? "" : ` - ${formatLocalDateTime(item.endTime)}`
	return `- [${item.id}] ${formatLocalDateTime(item.startTime)}${end}: ${item.title}${recurrence}`
}

function formatOccurrence(occurrence: CalendarOccurrence): string {
	const end = occurrence.endTime === null ? "" : ` - ${formatLocalDateTime(occurrence.endTime)}`
	const recurrence = occurrence.recurring ? " recurring" : ""
	return `- [${occurrence.itemId}] ${formatLocalDateTime(occurrence.startTime)}${end}: ${occurrence.title}${recurrence}`
}

function occurrenceMatchesQuery(occurrence: CalendarOccurrence, query: string): boolean {
	return itemMatchesQuery({
		id: occurrence.itemId,
		title: occurrence.title,
		description: occurrence.description,
		allDay: occurrence.allDay,
		metadata: occurrence.metadata,
		startTime: occurrence.startTime,
		endTime: occurrence.endTime,
		recurrence: occurrence.recurrence,
	}, query)
}

function publicItem(item: {
	id: number
	title: string
	description: string
	allDay: boolean
	metadata: Record<string, unknown>
	startTime: number
	endTime: number | null
	recurrence: string | null
}) {
	return {
		id: item.id,
		title: item.title,
		description: item.description,
		all_day: item.allDay,
		metadata: item.metadata,
		start_time: item.startTime,
		end_time: item.endTime,
		recurrence: item.recurrence,
	}
}

function publicOccurrence(occurrence: {
	itemId: number
	title: string
	description: string
	allDay: boolean
	metadata: Record<string, unknown>
	startTime: number
	endTime: number | null
	recurrence: string | null
	recurring: boolean
}) {
	return {
		item_id: occurrence.itemId,
		title: occurrence.title,
		description: occurrence.description,
		all_day: occurrence.allDay,
		metadata: occurrence.metadata,
		start_time: occurrence.startTime,
		end_time: occurrence.endTime,
		recurrence: occurrence.recurrence,
		recurring: occurrence.recurring,
	}
}

function requiredNumberArg(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a finite number`)
	return value
}

function optionalNullableNumberArg(value: unknown, field: string): number | null | undefined {
	if (value === null) return null
	return optionalFiniteNumberArg(value, field)
}

function nullableStringArg(value: unknown, field: string): string | null | undefined {
	if (value === null) return null
	return optionalStringArg(value, field)
}

function requiredIdArg(value: unknown): number {
	const id = requiredNumberArg(value, "id")
	if (!Number.isInteger(id) || id < 1) throw new Error("id must be a positive integer")
	return id
}

function metadataArg(value: unknown): Record<string, unknown> | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "object" || Array.isArray(value)) throw new Error("metadata must be an object")
	return value as Record<string, unknown>
}
