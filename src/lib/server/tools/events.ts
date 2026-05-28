import { llmString } from "../llm/strings"
import { getEventHandle, type EventItem, type EventItemPatch, type EventOccurrence, type JsonObject } from "../events/store"
import { optionalBooleanArg, optionalFiniteNumberArg, optionalStringArg, requiredStringArg, type BuiltinTool } from "./types"

export const eventTools: BuiltinTool[] = [
	{
		name: "event_item_add",
		definition: {
			type: "function",
			function: {
				name: "event_item_add",
				description: "",
				parameters: {
					type: "object",
					properties: {
						title: { type: "string", description: "" },
						description: { type: "string", description: "" },
						all_day: { type: "boolean", description: "" },
						metadata: { type: "object", description: "" },
						at: { type: "object", description: "" },
						until: { anyOf: [{ type: "object" }, { type: "null" }], description: "" },
						recurrence: { anyOf: [{ type: "object" }, { type: "null" }], description: "" },
					},
					required: ["title", "at"],
				},
			},
		},
		execute: async (args) => {
			const item = getEventHandle().createItem({
				title: requiredStringArg(args.title, "title"),
				description: optionalStringArg(args.description, "description"),
				allDay: optionalBooleanArg(args.all_day, "all_day"),
				metadata: jsonObjectArg(args.metadata, "metadata"),
				at: requiredJsonObjectArg(args.at, "at"),
				until: optionalNullableJsonObjectArg(args.until, "until"),
				recurrence: optionalNullableJsonObjectArg(args.recurrence, "recurrence"),
			})
			return {
				ok: true,
				text: llmString("tool_results.event_item.added", { id: item.id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "event_item_change",
		definition: {
			type: "function",
			function: {
				name: "event_item_change",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "number", description: "" },
						title: { type: "string", description: "" },
						description: { type: "string", description: "" },
						all_day: { type: "boolean", description: "" },
						metadata: { type: "object", description: "" },
						at: { type: "object", description: "" },
						until: { anyOf: [{ type: "object" }, { type: "null" }], description: "" },
						recurrence: { anyOf: [{ type: "object" }, { type: "null" }], description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: async (args) => {
			const id = requiredIdArg(args.id)
			const patch: EventItemPatch = {}
			if (Object.hasOwn(args, "title")) patch.title = requiredStringArg(args.title, "title")
			if (Object.hasOwn(args, "description")) patch.description = optionalStringArg(args.description, "description") ?? ""
			if (Object.hasOwn(args, "all_day")) patch.allDay = optionalBooleanArg(args.all_day, "all_day")
			if (Object.hasOwn(args, "metadata")) patch.metadata = jsonObjectArg(args.metadata, "metadata") ?? {}
			if (Object.hasOwn(args, "at")) patch.at = requiredJsonObjectArg(args.at, "at")
			if (Object.hasOwn(args, "until")) patch.until = optionalNullableJsonObjectArg(args.until, "until")
			if (Object.hasOwn(args, "recurrence")) patch.recurrence = optionalNullableJsonObjectArg(args.recurrence, "recurrence")
			const item = getEventHandle().updateItem(id, patch)
			if (!item) {
				return {
					ok: false,
					text: llmString("tool_results.event_item.not_found", { id }),
					data: { id, found: false },
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.event_item.changed", { id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "event_item_remove",
		definition: {
			type: "function",
			function: {
				name: "event_item_remove",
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
			const deleted = getEventHandle().deleteItem(id)
			return {
				ok: deleted,
				text: deleted
					? llmString("tool_results.event_item.removed", { id })
					: llmString("tool_results.event_item.not_found", { id }),
				data: { id, deleted },
			}
		},
	},
	{
		name: "event_item_show",
		definition: {
			type: "function",
			function: {
				name: "event_item_show",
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
			const item = getEventHandle().getItem(id)
			if (!item) {
				return {
					ok: false,
					text: llmString("tool_results.event_item.not_found", { id }),
					data: { id, found: false },
				}
			}
			return {
				ok: true,
				text: llmString("tool_results.event_item.shown", { id }),
				data: { item: publicItem(item) },
			}
		},
	},
	{
		name: "event_query",
		definition: {
			type: "function",
			function: {
				name: "event_query",
				description: "",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: "" },
						from: { type: "object", description: "" },
						to: { type: "object", description: "" },
						limit: { type: "number", description: "" },
					},
				},
			},
		},
		execute: async (args) => {
			const query = optionalStringArg(args.query, "query")?.trim()
			const hasFrom = Object.hasOwn(args, "from")
			const hasTo = Object.hasOwn(args, "to")
			const limit = optionalFiniteNumberArg(args.limit, "limit")
			if ((hasFrom || hasTo) && !(hasFrom && hasTo)) throw new Error("event_query requires both from and to for range queries")
			if (!query && !hasFrom) throw new Error("event_query requires query or a from/to range")

			const event = getEventHandle()
			const items = hasFrom ? [] : event.queryItems({ query: query ?? "", limit })
			const occurrences = hasFrom
				? event.listOccurrences({
					query: query ?? "",
					from: requiredJsonObjectArg(args.from, "from"),
					to: requiredJsonObjectArg(args.to, "to"),
					limit,
				})
				: []
			return {
				ok: true,
				text: llmString("tool_results.event_query.results", {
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

function formatItem(item: EventItem): string {
	const recurrence = item.recurrence ? " recurring" : ""
	const end = item.until === null ? "" : ` - ${formatJson(item.until)}`
	return `- [${item.id}] ${formatJson(item.at)}${end}: ${item.title}${recurrence}`
}

function formatOccurrence(occurrence: EventOccurrence): string {
	const recurrence = occurrence.recurring ? " recurring" : ""
	const end = occurrence.until === null ? "" : ` - ${formatJson(occurrence.until)}`
	return `- [${occurrence.itemId}] ${formatJson(occurrence.at)}${end}: ${occurrence.title}${recurrence}`
}

function publicItem(item: {
	id: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	until: JsonObject | null
	recurrence: JsonObject | null
}) {
	return {
		id: item.id,
		title: item.title,
		description: item.description,
		all_day: item.allDay,
		metadata: item.metadata,
		at: item.at,
		until: item.until,
		recurrence: item.recurrence,
	}
}

function publicOccurrence(occurrence: {
	itemId: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	until: JsonObject | null
	recurrence: JsonObject | null
	recurring: boolean
}) {
	return {
		item_id: occurrence.itemId,
		title: occurrence.title,
		description: occurrence.description,
		all_day: occurrence.allDay,
		metadata: occurrence.metadata,
		at: occurrence.at,
		until: occurrence.until,
		recurrence: occurrence.recurrence,
		recurring: occurrence.recurring,
	}
}

function requiredNumberArg(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} must be a finite number`)
	return value
}

function requiredIdArg(value: unknown): number {
	const id = requiredNumberArg(value, "id")
	if (!Number.isInteger(id) || id < 1) throw new Error("id must be a positive integer")
	return id
}

function jsonObjectArg(value: unknown, field: string): JsonObject | undefined {
	if (value === undefined || value === null) return undefined
	return requiredJsonObjectArg(value, field)
}

function requiredJsonObjectArg(value: unknown, field: string): JsonObject {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${field} must be an object`)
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
