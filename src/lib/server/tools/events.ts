import { dateArg, dateSchema, recurrenceSchema } from "./schedule-schema"
import { llmString } from "../llm/strings"
import {
	getEventHandle,
	type EventItem,
	type EventItemInput,
	type NativeScheduleInput,
	type EventItemPatch,
	type EventOccurrence,
	type JsonObject,
} from "../events/store"
import {
	optionalBooleanArg,
	optionalFiniteNumberArg,
	optionalStringArg,
	requiredStringArg,
	type BuiltinTool,
} from "./types"

const nullableRecurrenceRuleSchema = { anyOf: [recurrenceSchema, { type: "null" }] } as const

const nativeScheduleProperties = {
	inclusion_rules: {
		type: "array",
		items: recurrenceSchema,
		description: "Additional recurrence rules, combined with recurrence. Matching dates appear once.",
	},
	additional_dates: { type: "array", items: dateSchema, description: "Additional explicit occurrences." },
	excluded_dates: {
		type: "array",
		items: dateSchema,
		description: "Occurrences excluded by their original start date.",
	},
	exclusion_rules: {
		type: "array",
		items: recurrenceSchema,
		description: "Exclude occurrences matching these recurrence rules.",
	},
	exceptions: {
		type: "array",
		items: {
			type: "object",
			properties: {
				original_start: {
					type: "integer",
					description: "Original occurrence start in epoch milliseconds, returned by event_query.",
				},
				replacement: {
					anyOf: [
						{ type: "null" },
						{
							type: "object",
							properties: {
								title: { type: "string" },
								description: { type: "string" },
								at: dateSchema,
								all_day: { type: "boolean" },
								duration: { type: "string" },
								metadata: { type: "object" },
							},
							required: ["title", "at"],
							additionalProperties: false,
						},
					],
				},
			},
			required: ["original_start"],
			additionalProperties: false,
		},
		description: "A missing/null replacement cancels one occurrence; otherwise it moves or edits it.",
	},
} as const
function scheduleArgs(args: Record<string, unknown>): NativeScheduleInput {
	const result: NativeScheduleInput = {}
	if (Object.hasOwn(args, "inclusion_rules"))
		result.inclusionRules = args.inclusion_rules as NativeScheduleInput["inclusionRules"]
	if (Object.hasOwn(args, "additional_dates"))
		result.additionalDates = args.additional_dates as NativeScheduleInput["additionalDates"]
	if (Object.hasOwn(args, "excluded_dates"))
		result.excludedDates = args.excluded_dates as NativeScheduleInput["excludedDates"]
	if (Object.hasOwn(args, "exclusion_rules"))
		result.exclusionRules = args.exclusion_rules as NativeScheduleInput["exclusionRules"]
	if (Object.hasOwn(args, "exceptions")) {
		if (!Array.isArray(args.exceptions)) throw new Error("exceptions must be an array")
		result.exceptions = args.exceptions.map((value) => {
			const exception = requiredJsonObjectArg(value, "exception")
			const replacement =
				exception.replacement == null ? null : requiredJsonObjectArg(exception.replacement, "replacement")
			return {
				originalStart: exception.original_start as number,
				replacement: replacement
					? ({
							title: replacement.title,
							at: replacement.at,
							allDay: replacement.all_day,
							description: replacement.description,
							duration: replacement.duration,
							metadata: replacement.metadata,
						} as EventItemInput)
					: null,
			}
		})
	}
	return result
}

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
						at: { ...dateSchema, description: "" },
						duration: {
							anyOf: [
								{
									type: "string",
								},
								{ type: "null" },
							],
							description: "",
						},
						recurrence: { ...nullableRecurrenceRuleSchema, description: "" },
						...nativeScheduleProperties,
					},
					required: ["title", "at"],
				},
			},
		},
		execute: async (args) => {
			const item = await getEventHandle().createItem({
				title: requiredStringArg(args.title, "title"),
				description: optionalStringArg(args.description, "description"),
				allDay: optionalBooleanArg(args.all_day, "all_day"),
				metadata: jsonObjectArg(args.metadata, "metadata"),
				at: dateArg(args.at, "at"),
				duration: optionalNullableStringArg(args.duration, "duration"),
				recurrence: optionalNullableJsonObjectArg(args.recurrence, "recurrence"),
				...scheduleArgs(args),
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
						at: { ...dateSchema, description: "" },
						duration: {
							anyOf: [
								{
									type: "string",
								},
								{ type: "null" },
							],
							description: "",
						},
						recurrence: { ...nullableRecurrenceRuleSchema, description: "" },
						...nativeScheduleProperties,
					},
					required: ["id"],
				},
			},
		},
		execute: async (args) => {
			const id = requiredIdArg(args.id)
			const patch: EventItemPatch = { ...scheduleArgs(args) }
			if (Object.hasOwn(args, "title")) patch.title = requiredStringArg(args.title, "title")
			if (Object.hasOwn(args, "description"))
				patch.description = optionalStringArg(args.description, "description") ?? ""
			if (Object.hasOwn(args, "all_day")) patch.allDay = optionalBooleanArg(args.all_day, "all_day")
			if (Object.hasOwn(args, "metadata")) patch.metadata = jsonObjectArg(args.metadata, "metadata") ?? {}
			if (Object.hasOwn(args, "at")) patch.at = dateArg(args.at, "at")
			if (Object.hasOwn(args, "duration")) patch.duration = optionalNullableStringArg(args.duration, "duration")
			if (Object.hasOwn(args, "recurrence"))
				patch.recurrence = optionalNullableJsonObjectArg(args.recurrence, "recurrence")
			const item = await getEventHandle().updateItem(id, patch)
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
		execute: (args) => {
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
		execute: (args) => {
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
						from: { ...dateSchema, description: "" },
						to: { ...dateSchema, description: "" },
						limit: { type: "integer", minimum: 1, description: "Page size." },
						cursor: {
							type: "string",
							description: "next_cursor from the previous page; keep the range and query unchanged.",
						},
					},
				},
			},
		},
		execute: async (args, ctx) => {
			const query = optionalStringArg(args.query, "query")?.trim()
			const hasFrom = Object.hasOwn(args, "from")
			const hasTo = Object.hasOwn(args, "to")
			if ((hasFrom || hasTo) && !(hasFrom && hasTo))
				throw new Error("event_query requires both from and to for range queries")
			if (!query && !hasFrom) throw new Error("event_query requires query or a from/to range")

			const event = getEventHandle()
			const itemResult = hasFrom ? { items: [], warnings: [] } : event.queryItemsResult({ query: query ?? "" })
			const items = itemResult.items
			const occurrenceResult = hasFrom
				? await event.queryOccurrences({
						query: query ?? "",
						from: dateArg(args.from, "from"),
						to: dateArg(args.to, "to"),
						limit: optionalFiniteNumberArg(args.limit, "limit"),
						cursor: optionalStringArg(args.cursor, "cursor"),
						signal: ctx?.signal,
					})
				: { occurrences: [], truncated: false, warnings: [], nextCursor: null }
			const occurrences = occurrenceResult.occurrences
			const warnings = [...itemResult.warnings, ...(occurrenceResult.warnings ?? [])]
			return {
				ok: true,
				text: llmString("tool_results.event_query.results", {
					item_count: items.length,
					occurrence_count: occurrences.length,
					results:
						[
							...warnings.map((w) => `Warning: ${w}`),
							...items.map(formatItem),
							...occurrences.map(formatOccurrence),
						].join("\n") || "(none)",
				}),
				data: {
					...(warnings.length ? { warnings } : {}),
					...(occurrenceResult.truncated ? { truncated: true } : {}),
					next_cursor: occurrenceResult.nextCursor,
					items: items.map(publicItem),
					occurrences: occurrences.map(publicOccurrence),
				},
			}
		},
	},
]

function formatItem(item: EventItem): string {
	const recurrence = item.recurrence ? " recurring" : ""
	const duration = item.duration === "PT0S" ? "" : ` + ${item.duration}`
	return `- [${item.id}] ${formatJson(item.at)}${duration}: ${item.title}${recurrence}`
}

function formatOccurrence(occurrence: EventOccurrence): string {
	const recurrence = occurrence.recurring ? " recurring" : ""
	const duration = occurrence.duration === "PT0S" ? "" : ` + ${occurrence.duration}`
	return `- [${occurrence.itemId}] ${formatJson(occurrence.at)}${duration}: ${occurrence.title}${recurrence}`
}

function publicItem(item: EventItem) {
	return {
		id: item.id,
		title: item.title,
		description: item.description,
		all_day: item.allDay,
		metadata: item.metadata,
		at: item.at,
		duration: item.duration,
		recurrence: item.recurrence,
		inclusion_rules: item.inclusionRules ?? [],
		additional_dates: item.additionalDates ?? [],
		excluded_dates: item.excludedDates ?? [],
		exclusion_rules: item.exclusionRules ?? [],
		exceptions: (item.exceptions ?? []).map((e) => ({
			original_start: e.originalStart,
			replacement: e.replacement
				? {
						title: e.replacement.title,
						description: e.replacement.description,
						at: e.replacement.at,
						duration: e.replacement.duration,
						metadata: e.replacement.metadata,
						all_day: e.replacement.allDay,
					}
				: null,
		})),
	}
}

function publicOccurrence(occurrence: EventOccurrence) {
	return {
		item_id: occurrence.itemId,
		title: occurrence.title,
		description: occurrence.description,
		all_day: occurrence.allDay,
		metadata: occurrence.metadata,
		at: occurrence.at,
		duration: occurrence.duration,
		recurrence: occurrence.recurrence,
		recurring: occurrence.recurring,
		start_epoch_ms: occurrence.startEpochMs,
		end_epoch_ms: occurrence.endEpochMs,
		original_start_epoch_ms: occurrence.originalStartEpochMs,
	}
}

function requiredNumberArg(value: unknown, field: string): number {
	const number = optionalFiniteNumberArg(value, field)
	if (number === undefined) throw new Error(`${field} must be a finite number`)
	return number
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
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${field} must be an object`)
	return value as JsonObject
}

function optionalNullableJsonObjectArg(value: unknown, field: string): JsonObject | null | undefined {
	if (value === undefined) return undefined
	if (value === null) return null
	return requiredJsonObjectArg(value, field)
}

function optionalNullableStringArg(value: unknown, field: string): string | null | undefined {
	if (value === undefined) return undefined
	if (value === null) return null
	return optionalStringArg(value, field)
}

function formatJson(value: JsonObject): string {
	return JSON.stringify(value)
}
