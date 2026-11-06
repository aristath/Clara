import { executeDomainTool } from "../core/domain-tools.ts"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types"

export const presenceTools: BuiltinTool[] = [
	{
		name: "presence_write",
		get definition() {
			return builtinToolDefinition("presence_write")
		},
		execute: (args, ctx) => executeDomainTool("presence_write", args, ctx),
	},
	{
		name: "presence_read",
		get definition() {
			return builtinToolDefinition("presence_read")
		},
		execute: (args, ctx) => executeDomainTool("presence_read", args, ctx),
	},
]
