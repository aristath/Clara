import { dateSchema, recurrenceSchema } from "./schedule-schema"
import { getEventHandle } from "../events/store"
import { executeAgendaTool } from "../core/agenda-tools"
import type { BuiltinTool } from "./types"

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
		execute: (args, ctx) =>
			executeAgendaTool(
				"event_item_add",
				args,
				{ directory: getEventHandle().files.root, handle: getEventHandle().files.handle },
				ctx,
			),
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
		execute: (args, ctx) =>
			executeAgendaTool(
				"event_item_change",
				args,
				{ directory: getEventHandle().files.root, handle: getEventHandle().files.handle },
				ctx,
			),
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
		execute: (args, ctx) =>
			executeAgendaTool(
				"event_item_remove",
				args,
				{ directory: getEventHandle().files.root, handle: getEventHandle().files.handle },
				ctx,
			),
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
		execute: (args, ctx) =>
			executeAgendaTool(
				"event_item_show",
				args,
				{ directory: getEventHandle().files.root, handle: getEventHandle().files.handle },
				ctx,
			),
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
		execute: (args, ctx) =>
			executeAgendaTool(
				"event_query",
				args,
				{ directory: getEventHandle().files.root, handle: getEventHandle().files.handle },
				ctx,
			),
	},
]
