import { executeDomainTool } from "../core/domain-tools.ts"
import type { BuiltinTool } from "./types"

export const presenceTools: BuiltinTool[] = [
	{
		name: "presence_write",
		definition: {
			type: "function",
			function: {
				name: "presence_write",
				description: "",
				parameters: {
					type: "object",
					properties: { text: { type: "string", description: "" } },
					required: ["text"],
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => executeDomainTool("presence_write", args, ctx),
	},
	{
		name: "presence_read",
		definition: {
			type: "function",
			function: {
				name: "presence_read",
				description: "",
				parameters: {
					type: "object",
					properties: {
						id: { type: "string", description: "" },
						before: { type: "string", description: "" },
						limit: { type: "integer", minimum: 1, description: "" },
					},
					additionalProperties: false,
				},
			},
		},
		execute: (args, ctx) => executeDomainTool("presence_read", args, ctx),
	},
]
