import { executeDomainTool } from "../core/domain-tools.ts"
import { builtinToolDefinition } from "./native-registry.ts"
import type { BuiltinTool } from "./types.ts"

export const documentationTools: BuiltinTool[] = ["list_docs", "read_doc"].map((name) => ({
	name,
	get definition() {
		return builtinToolDefinition(name)
	},
	execute: (args, ctx) => executeDomainTool<string>(name, args, ctx),
}))
