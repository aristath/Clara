import { executeAgendaTool } from "../core/agenda-tools"
import { getEventHandle } from "../events/store"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"
export const eventTools: BuiltinTool[] = [
	{
		name: "event_item_add",
		get definition() {
			return builtinToolDefinition("event_item_add")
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
		get definition() {
			return builtinToolDefinition("event_item_change")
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
		get definition() {
			return builtinToolDefinition("event_item_remove")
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
		get definition() {
			return builtinToolDefinition("event_item_show")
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
		get definition() {
			return builtinToolDefinition("event_query")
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
