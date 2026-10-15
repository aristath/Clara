import { llmString } from "../llm/strings"
import {
	getEventHandle,
	type EventItem,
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

const dateObjectSchema = {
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
			description: "IANA time-zone identifier for the local wall time, for example Europe/Athens.",
		},
	},
} as const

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

const recurrenceRuleSchema = {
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
			description: "Maximum number of recurrence instances. Do not combine with until.",
		},
		until: {
			type: "string",
			pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2})?$",
			description:
				"Local recurrence end, formatted YYYY-MM-DDTHH:mm or YYYY-MM-DDTHH:mm:ss. Do not combine with count.",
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

const nullableRecurrenceRuleSchema = { anyOf: [recurrenceRuleSchema, { type: "null" }] } as const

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
						at: { ...dateObjectSchema, description: "" },
						duration: {
							anyOf: [
								{
									type: "string",
									pattern:
										"^P(?:([0-9]+)Y)?(?:([0-9]+)M)?(?:([0-9]+)W)?(?:([0-9]+)D)?(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9]+)S)?)?$",
								},
								{ type: "null" },
							],
							description: "",
						},
						recurrence: { ...nullableRecurrenceRuleSchema, description: "" },
					},
					required: ["title", "at"],
				},
			},
		},
		execute: (args) => {
			const item = getEventHandle().createItem({
				title: requiredStringArg(args.title, "title"),
				description: optionalStringArg(args.description, "description"),
				allDay: optionalBooleanArg(args.all_day, "all_day"),
				metadata: jsonObjectArg(args.metadata, "metadata"),
				at: requiredJsonObjectArg(args.at, "at"),
				duration: optionalNullableStringArg(args.duration, "duration"),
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
						at: { ...dateObjectSchema, description: "" },
						duration: {
							anyOf: [
								{
									type: "string",
									pattern:
										"^P(?:([0-9]+)Y)?(?:([0-9]+)M)?(?:([0-9]+)W)?(?:([0-9]+)D)?(?:T(?:([0-9]+)H)?(?:([0-9]+)M)?(?:([0-9]+)S)?)?$",
								},
								{ type: "null" },
							],
							description: "",
						},
						recurrence: { ...nullableRecurrenceRuleSchema, description: "" },
					},
					required: ["id"],
				},
			},
		},
		execute: (args) => {
			const id = requiredIdArg(args.id)
			const patch: EventItemPatch = {}
			if (Object.hasOwn(args, "title")) patch.title = requiredStringArg(args.title, "title")
			if (Object.hasOwn(args, "description"))
				patch.description = optionalStringArg(args.description, "description") ?? ""
			if (Object.hasOwn(args, "all_day")) patch.allDay = optionalBooleanArg(args.all_day, "all_day")
			if (Object.hasOwn(args, "metadata")) patch.metadata = jsonObjectArg(args.metadata, "metadata") ?? {}
			if (Object.hasOwn(args, "at")) patch.at = requiredJsonObjectArg(args.at, "at")
			if (Object.hasOwn(args, "duration")) patch.duration = optionalNullableStringArg(args.duration, "duration")
			if (Object.hasOwn(args, "recurrence"))
				patch.recurrence = optionalNullableJsonObjectArg(args.recurrence, "recurrence")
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
						from: { ...dateObjectSchema, description: "" },
						to: { ...dateObjectSchema, description: "" },
					},
				},
			},
		},
		execute: (args) => {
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
				? event.queryOccurrences({
						query: query ?? "",
						from: requiredJsonObjectArg(args.from, "from"),
						to: requiredJsonObjectArg(args.to, "to"),
					})
				: { occurrences: [], truncated: false }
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

function publicItem(item: {
	id: number
	title: string
	description: string
	allDay: boolean
	metadata: JsonObject
	at: JsonObject
	duration: string
	recurrence: JsonObject | null
}) {
	return {
		id: item.id,
		title: item.title,
		description: item.description,
		all_day: item.allDay,
		metadata: item.metadata,
		at: item.at,
		duration: item.duration,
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
	duration: string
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
		duration: occurrence.duration,
		recurrence: occurrence.recurrence,
		recurring: occurrence.recurring,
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
