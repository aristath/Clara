import { executeAgendaTool } from "../core/agenda-tools"
import { getTodoHandle } from "../todos/store"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"

export const todoTools: BuiltinTool[] = [
	{
		name: "todo_add",
		get definition() {
			return builtinToolDefinition("todo_add")
		},
		execute: (args, ctx) => executeAgendaTool("todo_add", args, { directory: getTodoHandle().root }, ctx),
	},
	{
		name: "todo_change",
		get definition() {
			return builtinToolDefinition("todo_change")
		},
		execute: (args, ctx) => executeAgendaTool("todo_change", args, { directory: getTodoHandle().root }, ctx),
	},
	{
		name: "todo_complete",
		get definition() {
			return builtinToolDefinition("todo_complete")
		},
		execute: (args, ctx) => executeAgendaTool("todo_complete", args, { directory: getTodoHandle().root }, ctx),
	},
	{
		name: "todo_remove",
		get definition() {
			return builtinToolDefinition("todo_remove")
		},
		execute: (args, ctx) => executeAgendaTool("todo_remove", args, { directory: getTodoHandle().root }, ctx),
	},
	{
		name: "todo_show",
		get definition() {
			return builtinToolDefinition("todo_show")
		},
		execute: (args, ctx) => executeAgendaTool("todo_show", args, { directory: getTodoHandle().root }, ctx),
	},
	{
		name: "todo_query",
		get definition() {
			return builtinToolDefinition("todo_query")
		},
		execute: (args, ctx) => executeAgendaTool("todo_query", args, { directory: getTodoHandle().root }, ctx),
	},
]
