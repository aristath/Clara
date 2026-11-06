import { completeDateSchema, recurrenceSchema } from "./schedule-schema"
import { getTodoHandle, TODO_PRIORITIES } from "../todos/store"
import { executeAgendaTool } from "../core/agenda-tools"
import type { BuiltinTool } from "./types"

const nullableDueAtSchema = { anyOf: [completeDateSchema, { type: "null" }] } as const
const prioritySchema = { type: "string", enum: TODO_PRIORITIES } as const
const tagsSchema = { type: "array", items: { type: "string" } } as const
const dependencyIdsSchema = { type: "array", items: { type: "integer", minimum: 1 } } as const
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
		execute: (args, ctx) => executeAgendaTool("todo_add", args, { directory: getTodoHandle().root }, ctx),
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
		execute: (args, ctx) => executeAgendaTool("todo_change", args, { directory: getTodoHandle().root }, ctx),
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
		execute: (args, ctx) => executeAgendaTool("todo_complete", args, { directory: getTodoHandle().root }, ctx),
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
		execute: (args, ctx) => executeAgendaTool("todo_remove", args, { directory: getTodoHandle().root }, ctx),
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
		execute: (args, ctx) => executeAgendaTool("todo_show", args, { directory: getTodoHandle().root }, ctx),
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
		execute: (args, ctx) => executeAgendaTool("todo_query", args, { directory: getTodoHandle().root }, ctx),
	},
]
