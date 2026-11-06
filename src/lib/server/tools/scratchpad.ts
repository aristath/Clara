import { executeDomainTool } from "../core/domain-tools.ts"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"

export const scratchpadTools: BuiltinTool[] = [
	{
		name: "scratchpad_read",
		get definition() {
			return builtinToolDefinition("scratchpad_read")
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_read", args, ctx),
	},

	{
		name: "scratchpad_write",
		get definition() {
			return builtinToolDefinition("scratchpad_write")
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_write", args, ctx),
	},

	{
		name: "scratchpad_list",
		get definition() {
			return builtinToolDefinition("scratchpad_list")
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_list", args, ctx),
	},

	{
		name: "scratchpad_json_read",
		get definition() {
			return builtinToolDefinition("scratchpad_json_read")
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_json_read", args, ctx),
	},

	{
		name: "scratchpad_json_write",
		get definition() {
			return builtinToolDefinition("scratchpad_json_write")
		},
		execute: (args, ctx) => executeDomainTool("scratchpad_json_write", args, ctx),
	},
]
